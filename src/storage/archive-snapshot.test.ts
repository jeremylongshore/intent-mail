import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
const { createArchiveSnapshot, verifyArchiveSnapshot } = await import('./services/archive-snapshot.js');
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

    expect(manifest).toMatchObject({ format: 'intentmail-archive-snapshot-v1', state: 'complete', database: { integrity: 'ok', schemaVersion: 28 },
      counts: { accounts: 1, messages: 1, folders: 1, cursors: 1 } });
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

  it('does not publish a completion manifest when artifact copying is interrupted', async () => {
    const destination = join(root, 'snapshots', 'interrupted');
    await expect(createArchiveSnapshot(destination, { onProgress(stage) {
      if (stage === 'artifacts-copied') throw new Error('synthetic interrupted copy');
    } })).rejects.toThrow('synthetic interrupted copy');
    expect(() => readFileSync(join(destination, 'manifest.json'))).toThrow();
    expect(getDatabase().prepare('SELECT subject FROM emails WHERE id=?').get(emailId)).toEqual({ subject: 'after snapshot' });
  });
});
