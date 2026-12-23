import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'intentmail-snapshot-'));
process.env.INTENTMAIL_DB_PATH = join(root, 'live', 'intentmail.db');
const { initDatabase, closeDatabase, getDatabase } = await import('./database.js');
const { runMigrations } = await import('./migrations.js');
const { createAccount } = await import('./services/account-storage.js');
const { storeBlob } = await import('./blob-store.js');
const { preparePrivateDirectory, writePrivateFile } = await import('./private-state.js');
const { createArchiveSnapshot, restoreArchiveSnapshot, verifyArchiveSnapshot } = await import('./services/archive-snapshot.js');
let emailId: number;
let accountId: number;
let attachmentPath: string;
let blob: { sha256: string; size: number };
beforeAll(async () => {
  await initDatabase(); runMigrations();
  accountId = createAccount({ provider: 'imap', email: 'fixture@example.invalid' }).id;
  const email = getDatabase().prepare(`INSERT INTO emails (account_id,provider_message_id,from_address,to_addresses,subject,date)
    VALUES (?,?,?,?,?,?)`).run(accountId, 'synthetic-remote-id', 'sender@example.invalid', '[]', 'synthetic mail', '2026-01-01');
  emailId = Number(email.lastInsertRowid);
  getDatabase().prepare('INSERT INTO mail_folders (account_id,folder_id,display_name,selected) VALUES (?,?,?,1)').run(accountId, 'INBOX', 'Inbox');
  getDatabase().prepare('INSERT INTO sync_cursors (account_id,folder_id,kind,cursor_json,revision) VALUES (?,?,?,?,1)')
    .run(accountId, 'INBOX', 'imap', JSON.stringify({ uidValidity: 7, uidNext: 42 }));
  const original = Buffer.from('synthetic original RFC 5322 bytes');
  blob = await storeBlob([original]);
  const source = getDatabase().prepare(`INSERT INTO archive_sources
    (account_id,folder_id,epoch,remote_id,sha256,size_bytes,provenance,parse_status,email_id,captured_at)
    VALUES (?,?,?,?,?,?,'provider-original','parsed',?,?)`).run(accountId, 'INBOX', '7', '42', blob.sha256, blob.size, emailId, Date.now());
  getDatabase().prepare('INSERT INTO archive_parts (source_id,part_id,sha256,size_bytes) VALUES (?,?,?,?)')
    .run(Number(source.lastInsertRowid), '1', blob.sha256, blob.size);
  const attachmentDir = join(root, 'live', 'attachment-cache'); preparePrivateDirectory(attachmentDir);
  attachmentPath = join(attachmentDir, 'synthetic-attachment');
  const attachmentBytes = Buffer.from('synthetic attachment bytes');
  writePrivateFile(attachmentPath, attachmentBytes);
  getDatabase().prepare('INSERT INTO attachments (email_id,filename,mime_type,size_bytes,local_path) VALUES (?,?,?,?,?)')
    .run(emailId, 'fixture.txt', 'text/plain', attachmentBytes.length, attachmentPath);
  getDatabase().prepare('INSERT INTO attachments (email_id,filename,mime_type,size_bytes) VALUES (?,?,?,?)')
    .run(emailId, 'uncached.txt', 'text/plain', 50);
});
afterAll(() => { closeDatabase(); rmSync(root, { recursive: true, force: true }); });

describe('private archive snapshots', () => {
  it('captures a consistent database, cursor, source blobs and attachment manifest under a writer lock', async () => {
    const destination = join(root, 'snapshots', 'complete');
    const competingWriter = new Database(process.env.INTENTMAIL_DB_PATH!, { timeout: 25 });
    const manifest = await createArchiveSnapshot(destination, { onProgress(stage) {
      if (stage === 'database-copied') {
        expect(() => competingWriter.prepare("UPDATE emails SET subject='concurrent change' WHERE id=?").run(emailId))
          .toThrow(/locked|busy/i);
      }
    } });
    competingWriter.prepare("UPDATE emails SET subject='after snapshot' WHERE id=?").run(emailId);
    competingWriter.close();

    expect(manifest).toMatchObject({ format: 'intentmail-archive-snapshot-v1', state: 'complete', database: { integrity: 'ok', schemaVersion: 36 },
      counts: { accounts: 1, messages: 1, folders: 1, cursors: 1, attachmentRecords: 2 } });
    expect(manifest.blobs).toHaveLength(1);
    expect(manifest.blobs[0]).toMatchObject({ sha256: blob.sha256, bytes: blob.size });
    expect(manifest.attachments).toHaveLength(1);
    expect(manifest.attachments[0]).toMatchObject({ id: 1, sha256: createHash('sha256').update('synthetic attachment bytes').digest('hex'), bytes: Buffer.byteLength('synthetic attachment bytes') });
    expect(readFileSync(join(destination, manifest.blobs[0]!.path))).toEqual(Buffer.from('synthetic original RFC 5322 bytes'));
    expect(readFileSync(join(destination, manifest.attachments[0]!.path))).toEqual(Buffer.from('synthetic attachment bytes'));
    expect(JSON.parse(readFileSync(join(destination, 'manifest.json'), 'utf8'))).toEqual(manifest);
    const snapshotDb = new Database(join(destination, 'intentmail.db'), { readonly: true, fileMustExist: true });
    try {
      expect(snapshotDb.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(snapshotDb.prepare('SELECT subject FROM emails WHERE id=?').get(emailId)).toEqual({ subject: 'synthetic mail' });
      expect(JSON.parse((snapshotDb.prepare('SELECT cursor_json FROM sync_cursors WHERE account_id=?').get(accountId) as { cursor_json: string }).cursor_json))
        .toEqual({ uidValidity: 7, uidNext: 42 });
    } finally { snapshotDb.close(); }
  });

  it('verifies bundle-only artifacts and catches omitted, corrupt, and missing files', async () => {
    const bundle = join(root, 'snapshots', 'recovery');
    const manifest = await createArchiveSnapshot(bundle);
    const manifestPath = join(bundle, 'manifest.json');
    const originalManifest = readFileSync(manifestPath);
    const receipt = verifyArchiveSnapshot(bundle);
    expect(receipt).toMatchObject({ state: 'verified', counts: manifest.counts, snapshotTime: manifest.createdAt,
      manifestSha256: createHash('sha256').update(originalManifest).digest('hex'), databaseSha256: manifest.database.sha256,
      blobs: 1, attachments: 1 });
    const cli = fileURLToPath(new URL('../cli/index.ts', import.meta.url));
    const cliReceipt = execFileSync(process.execPath, ['--import', 'tsx', cli, 'archive', 'verify-snapshot', bundle], {
      encoding: 'utf8', env: { ...process.env, INTENTMAIL_DB_PATH: '/unavailable/archive/intentmail.db' },
    });
    expect(JSON.parse(cliReceipt)).toMatchObject({ state: 'verified', manifestSha256: receipt.manifestSha256 });
    // Earlier v1 manifests omitted the metadata count. Derive it from their verified database.
    const { attachmentRecords, ...legacyCounts } = manifest.counts;
    writePrivateFile(manifestPath, JSON.stringify({ ...manifest, counts: legacyCounts }));
    expect(verifyArchiveSnapshot(bundle)).toMatchObject({ counts: { attachmentRecords: 2 }, attachments: 1 });
    writePrivateFile(manifestPath, JSON.stringify({ ...manifest, counts: { ...legacyCounts, attachmentRecords: attachmentRecords + 1 } }));
    expect(() => verifyArchiveSnapshot(bundle)).toThrow('attachment record count mismatch');
    writePrivateFile(manifestPath, originalManifest);
    const sidecar = join(bundle, 'intentmail.db-wal');
    writePrivateFile(sidecar, 'unrelated WAL');
    expect(() => verifyArchiveSnapshot(bundle)).toThrow('unexpected SQLite sidecars');
    rmSync(sidecar);
    writePrivateFile(manifestPath, JSON.stringify({ ...manifest, blobs: [] }));
    expect(() => verifyArchiveSnapshot(bundle)).toThrow('omits referenced artifacts');
    writePrivateFile(manifestPath, originalManifest);
    const part = join(bundle, manifest.attachments[0]!.path);
    writePrivateFile(part, Buffer.alloc(manifest.attachments[0]!.bytes));
    expect(() => verifyArchiveSnapshot(bundle)).toThrow('artifact digest mismatch');
    rmSync(part);
    expect(() => verifyArchiveSnapshot(bundle)).toThrow(/ENOENT/);
  });

  it('restores blob and cache paths, full-text indexes and cursor into an exclusive offline directory', async () => {
    const bundle = join(root, 'snapshots', 'relocation');
    const dest = join(root, 'recovered');
    const vector = Buffer.from(new Float32Array(384).fill(0.125).buffer);
    getDatabase().prepare("UPDATE emails SET subject='after snapshot' WHERE id=?").run(emailId);
    getDatabase().prepare("UPDATE attachments SET text_extraction_status='indexed',extracted_text='recoverablephrase' WHERE id=1").run();
    getDatabase().prepare('DELETE FROM attachment_text_fts WHERE rowid=1').run();
    getDatabase().prepare('INSERT INTO message_embeddings(email_id,model_digest,vector) VALUES(?,?,?)')
      .run(emailId, 'synthetic-model', vector);
    const manifest = await createArchiveSnapshot(bundle);
    const cli = fileURLToPath(new URL('../cli/index.ts', import.meta.url));
    const receipt = execFileSync(process.execPath, ['--import', 'tsx', cli, 'archive', 'restore-snapshot', bundle, dest], {
      encoding: 'utf8', env: { ...process.env, INTENTMAIL_DB_PATH: '/unavailable/archive/intentmail.db' },
    });
    expect(JSON.parse(receipt)).toMatchObject({ state: 'restored', counts: manifest.counts });
    const recovered = new Database(join(dest, 'intentmail.db'), { readonly: true, fileMustExist: true });
    try {
      expect(recovered.prepare('SELECT model_digest,vector FROM message_embeddings WHERE email_id=?').get(emailId))
        .toEqual({ model_digest: 'synthetic-model', vector });
      const path = recovered.prepare('SELECT local_path FROM attachments WHERE id=1').pluck().get() as string;
      expect(path.startsWith(join(dest, 'attachment-cache') + '/')).toBe(true);
      expect(readFileSync(path).toString()).toBe('synthetic attachment bytes');
      expect(recovered.prepare("SELECT rowid FROM attachment_text_fts WHERE attachment_text_fts MATCH 'recoverablephrase'").pluck().get()).toBe(1);
      expect(recovered.prepare("SELECT rowid FROM emails_fts WHERE emails_fts MATCH 'snapshot'").pluck().get()).toBe(emailId);
      expect(recovered.prepare('SELECT revision FROM sync_cursors').pluck().get()).toBe(1);
      const sha = blob.sha256;
      expect(readFileSync(join(dest, 'blobs','objects','sha256',sha.slice(0,2),sha.slice(2,4),sha)).toString()).toBe('synthetic original RFC 5322 bytes');
    } finally { recovered.close(); }
    expect(() => restoreArchiveSnapshot(bundle, dest)).toThrow(/EEXIST/);
    rmSync(join(bundle, manifest.blobs[0]!.path));
    const failed = join(root, 'failed');
    expect(() => restoreArchiveSnapshot(bundle, failed)).toThrow();
    expect(existsSync(failed)).toBe(false);
  });

  it('refuses to install a snapshot from a newer schema and preserves its original bytes', async () => {
    const bundle = join(root, 'snapshots', 'future-schema');
    const dest = join(root, 'incompatible');
    const db = getDatabase();
    db.prepare("INSERT INTO migrations(version,name,checksum) VALUES (10000,'future','synthetic')").run();
    try { await createArchiveSnapshot(bundle); }
    finally { db.prepare('DELETE FROM migrations WHERE version=10000').run(); }
    const before = verifyArchiveSnapshot(bundle);
    expect(() => restoreArchiveSnapshot(bundle, dest)).toThrow('matching application version');
    expect(existsSync(dest)).toBe(false);
    expect(verifyArchiveSnapshot(bundle).databaseSha256).toBe(before.databaseSha256);
  });

  it('does not publish a completion manifest when artifact copying is interrupted', async () => {
    const destination = join(root, 'snapshots', 'interrupted');
    await expect(createArchiveSnapshot(destination, { onProgress(stage) {
      if (stage === 'artifacts-copied') throw new Error('synthetic interrupted copy');
    } })).rejects.toThrow('synthetic interrupted copy');
    expect(() => readFileSync(join(destination, 'manifest.json'))).toThrow();
    expect(getDatabase().prepare('SELECT subject FROM emails WHERE id=?').get(emailId)).toEqual({ subject: 'after snapshot' });
  });
});
