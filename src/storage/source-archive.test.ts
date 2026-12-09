import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, readdirSync, statSync, unlinkSync, writeFileSync, symlinkSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fork, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';

const root = mkdtempSync(join(tmpdir(), 'intentmail-source-archive-'));
const mask = process.umask(); process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const { initDatabase, getDatabase, closeDatabase } = await import('./database.js');
const { runMigrations } = await import('./migrations.js');
const { storeBlob, readBlob, removeBlobObject, MAX_ARCHIVE_BYTES } = await import('./blob-store.js');
const { captureOriginal, captureArchivePart, readOriginal, readArchivePart, inspectSourceArchive, listSourceArchives, commitSourceArchive, markArchiveParseFailure, markArchivePartUnavailable } = await import('./services/source-archive.js');
const { readPreservedAttachment, hasPreservedSource } = await import('./services/source-archive.js');
const { createAccount } = await import('./services/account-storage.js');
const { upsertEmail } = await import('./services/email-storage.js');
const { upsertFolder, commitFolderPage, getFolderCursor } = await import('./services/folder-state.js');
const { runAccountSync, acquireSyncLease, withSyncLease, releaseSyncLease } = await import('../sync/account-lease.js');
const { issueAccessGrant, withAccessToken, withAccount, revokeAccessGrant } = await import('../security/access.js');
const { writeAccessTokenFile } = await import('../security/credential-file.js');
const { mailListOriginalsTool } = await import('../mcp/tools/mail-list-originals.js');
const { mailGetOriginalTool } = await import('../mcp/tools/mail-get-original.js');
const { approveFixtureAccount } = await import('../../tests/helpers/account-permissions.js');
const { EmailProvider } = await import('../types/account.js');
const children = new Set<ChildProcess>();
let sequence = 0;
function identity() {
  const accountId = createAccount({ provider: EmailProvider.IMAP, email: `archive-${++sequence}@example.invalid` }).id;
  approveFixtureAccount(accountId); upsertFolder({ accountId, folderId: 'INBOX', displayName: 'Inbox' });
  return { accountId, folderId: 'INBOX', epoch: '1', remoteId: 'source' };
}
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const file = (sha256: string) => join(root, 'blobs', 'objects', 'sha256', sha256.slice(0, 2), sha256.slice(2, 4), sha256);
const staged = () => readdirSync(join(root, 'blobs', 'objects', 'staging'));
beforeAll(async () => { await initDatabase(); runMigrations(); });
afterEach(async () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; }
  children.clear(); vi.restoreAllMocks();
});
afterAll(() => { closeDatabase(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });

describe('immutable original and attachment storage', () => {
  it('publishes and registers under one writer transaction, with safe rollback and orphan retry', async () => {
    const { default: Database } = await import('better-sqlite3');
    const observer = new Database(join(root, 'mail.db'), { timeout: 0 });
    const db = getDatabase(); db.exec('CREATE TABLE publication_fixture (sha256 TEXT PRIMARY KEY)');
    const bytes = Buffer.from('transactional publication fixture'); const reference = { sha256: hash(bytes), size: bytes.length };
    const publish = (fail: boolean) => storeBlob([bytes], { commit: (ref, publishBytes) => {
      db.transaction(() => {
        expect(() => observer.exec('BEGIN IMMEDIATE')).toThrow('database is locked');
        publishBytes(); expect(readBlob(ref)).toEqual(bytes);
        db.prepare('INSERT INTO publication_fixture VALUES (?)').run(ref.sha256);
        if (fail) throw new Error('synthetic reference failure');
      }).immediate();
    } });
    try {
      await expect(publish(true)).rejects.toThrow('synthetic reference failure');
      expect(db.prepare('SELECT * FROM publication_fixture').all()).toEqual([]);
      // Rollback may leave verified, unreferenced bytes, never a missing complete reference.
      expect(readBlob(reference)).toEqual(bytes);
      expect(await publish(false)).toEqual(reference);
      expect(db.prepare('SELECT * FROM publication_fixture').all()).toEqual([{ sha256: reference.sha256 }]);
      db.transaction(() => {
        db.prepare('DELETE FROM publication_fixture WHERE sha256=?').run(reference.sha256);
        expect(removeBlobObject(reference.sha256)).toBe(true);
        expect(removeBlobObject(reference.sha256)).toBe(false);
      }).immediate();
    } finally { observer.close(); db.exec('DROP TABLE publication_fixture'); }
  });

  it('rejects a missing or deferred publication callback and invalidates escaped publishers', async () => {
    const before = staged(); let late!: () => void;
    await expect(storeBlob([Buffer.from('deferred fixture')], { commit: (_ref, publishBytes) => { late = publishBytes; } }))
      .rejects.toMatchObject({ code: 'BLOB_INVALID' });
    expect(() => late()).toThrow('BLOB_INVALID');
    await expect(storeBlob([Buffer.from('double publication')], { commit: (_ref, publishBytes) => { publishBytes(); publishBytes(); } }))
      .rejects.toMatchObject({ code: 'BLOB_INVALID' });
    expect(staged()).toEqual(before);
    expect(() => removeBlobObject('../outside')).toThrow('BLOB_INVALID');
  });

  it('retrieves attachments from the current binding when an older original version is replayed', async () => {
    const key = identity(); const first = await captureOriginal(key, [Buffer.from('first version')]);
    const second = await captureOriginal(key, [Buffer.from('second version')]);
    await captureArchivePart(key.accountId, first, 'part', [Buffer.from('old attachment')]);
    await captureArchivePart(key.accountId, second, 'part', [Buffer.from('new attachment')]);
    const email = upsertEmail({ accountId: key.accountId, providerMessageId: 'replayed', from: { address: '' }, to: [], subject: 'replayed', date: '2026-12-08' });
    const bind = (id: number) => getDatabase().transaction(() => commitSourceArchive(key.accountId, id, email.id))();
    bind(first); bind(second); expect(readPreservedAttachment(email.id, 'part')?.toString()).toBe('new attachment');
    bind(first); expect(readPreservedAttachment(email.id, 'part')?.toString()).toBe('old attachment');
    expect(readArchivePart(key.accountId, second, 'part').toString()).toBe('new attachment');
    getDatabase().prepare('DELETE FROM archive_sources WHERE id=?').run(first);
    expect(hasPreservedSource(email.id)).toBe(false); expect(readPreservedAttachment(email.id, 'part')).toBeNull();
    expect(readArchivePart(key.accountId, second, 'part').toString()).toBe('new attachment');
    expect(getDatabase().pragma('foreign_key_check')).toEqual([]);
  });
  it('rolls back every archive metadata write if its lease expires at the database boundary', async () => {
    const key = identity(); const id = await captureOriginal(key, [Buffer.from('fenced original')]);
    const db = getDatabase(); const lease = acquireSyncLease(key.accountId); const signal = new AbortController().signal;
    const cases: Array<{ table: string; event: string; predicate: string; write: () => unknown }> = [
      { table: 'archive_sources', event: 'INSERT', predicate: `NEW.account_id=${key.accountId}`,
        write: () => captureOriginal({ ...key, remoteId: 'fenced-new' }, [Buffer.from('unreferenced complete bytes')]) },
      { table: 'archive_parts', event: 'INSERT', predicate: `NEW.source_id=${id}`,
        write: () => captureArchivePart(key.accountId, id, 'fenced-part', [Buffer.from('part')]) },
      { table: 'archive_parts', event: 'INSERT', predicate: `NEW.source_id=${id}`,
        write: () => markArchivePartUnavailable(key.accountId, id, 'fenced-reference', 'REFERENCE_ATTACHMENT') },
      { table: 'archive_sources', event: 'UPDATE', predicate: `NEW.id=${id}`,
        write: () => markArchiveParseFailure(key.accountId, id, 'MIME_PARSE_FAILED') },
    ];
    try {
      for (const entry of cases) {
        db.exec(`CREATE TRIGGER expire_archive_write AFTER ${entry.event} ON ${entry.table} WHEN ${entry.predicate}
          BEGIN UPDATE sync_schedule SET expires_at=0 WHERE account_id=${key.accountId}; END;`);
        try { await expect(Promise.resolve().then(() => withSyncLease(lease, signal, entry.write))).rejects.toMatchObject({ code: 'SYNC_LEASE_LOST' }); }
        finally { db.exec('DROP TRIGGER expire_archive_write'); }
        expect(inspectSourceArchive(key.accountId, id)).toMatchObject({ parseStatus: 'pending', diagnostic: null, parts: [] });
        expect(listSourceArchives(key.accountId).items).toHaveLength(1);
      }
    } finally { releaseSyncLease(lease); }
  });
  it('exposes verified bounded original reads through scoped MCP and the actual credential-file CLI', async () => {
    const key = identity(); const foreign = identity(); const bytes = Buffer.from('Subject: café\r\n\r\nprivate synthetic original\x00');
    const id = await captureOriginal(key, [bytes]); const foreignId = await captureOriginal(foreign, [Buffer.from('foreign')]);
    const reader = issueAccessGrant({ label: 'original reader', accountIds: [key.accountId], capabilities: ['read'] });
    await withAccessToken(reader.token, async () => {
      const listing = JSON.parse((await mailListOriginalsTool.handler({})).content[0].text);
      expect(listing.items).toHaveLength(1); expect(listing.items[0]).toMatchObject({ id, availability: 'available' });
      const chunks: Buffer[] = []; let offset = 0;
      for (;;) {
        const chunk = JSON.parse((await mailGetOriginalTool.handler({ sourceId: id, offset, limit: 7 })).content[0].text);
        expect(chunk.sha256).toBe(hash(bytes)); chunks.push(Buffer.from(chunk.content, 'base64'));
        if (chunk.nextOffset === null) break; offset = chunk.nextOffset;
      }
      expect(Buffer.concat(chunks)).toEqual(bytes);
      for (const sourceId of [foreignId, 999999]) await expect(mailGetOriginalTool.handler({ sourceId })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      await expect(mailListOriginalsTool.handler({ accountId: foreign.accountId })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      await expect(mailGetOriginalTool.handler({ sourceId: id, limit: 1048577 })).rejects.toThrow();
    });
    const tokenFile = join(root, 'original-reader'); writeAccessTokenFile(tokenFile, reader.token);
    const cli = (args: string[]) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', 'archive', ...args], {
        env: { PATH: process.env.PATH, HOME: root, INTENTMAIL_DB_PATH: join(root, 'mail.db'), INTENTMAIL_ACCESS_TOKEN_FILE: tokenFile },
        stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000,
      }); children.add(child);
      let stdout = ''; let stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', reject); child.on('close', code => resolve({ code, stdout, stderr }));
    });
    const listed = await cli(['sources', String(key.accountId)]);
    expect(listed.code).toBe(0); expect(JSON.parse(listed.stdout).items[0]).toMatchObject({ id });
    const read = await cli(['read-source', String(key.accountId), String(id)]);
    expect(read.code).toBe(0); expect(Buffer.from(JSON.parse(read.stdout).content, 'base64')).toEqual(bytes);
    const denied = await cli(['read-source', String(key.accountId), String(foreignId)]); expect(denied.code).not.toBe(0);
    expect([listed, read, denied].map(r => r.stdout + r.stderr).join('')).not.toContain(reader.token);
    unlinkSync(file(hash(bytes)));
    await withAccessToken(reader.token, async () => {
      expect(JSON.parse((await mailListOriginalsTool.handler({})).content[0].text).items[0].availability).toBe('missing');
      await expect(mailGetOriginalTool.handler({ sourceId: id })).rejects.toMatchObject({ code: 'BLOB_UNAVAILABLE' });
    });
  }, 20000);
  it('round-trips binary and empty streams, verifies duplicate bytes and uses private hash-only paths', async () => {
    const bytes = Buffer.from([0, 255, 128, 13, 10, 0, 1]);
    const ref = await storeBlob([bytes.subarray(0, 3), bytes.subarray(3)], { expectedSize: bytes.length });
    expect(ref).toEqual({ sha256: hash(bytes), size: bytes.length }); expect(readBlob(ref)).toEqual(bytes);
    const inode = statSync(file(ref.sha256)).ino;
    expect(await storeBlob([bytes])).toEqual(ref); expect(statSync(file(ref.sha256)).ino).toBe(inode);
    expect(statSync(file(ref.sha256)).mode & 0o777).toBe(0o600);
    expect(statSync(join(root, 'blobs', 'objects')).mode & 0o777).toBe(0o700);
    const empty = await storeBlob([], { expectedSize: 0 }); expect(readBlob(empty)).toEqual(Buffer.alloc(0));
    expect(staged()).toEqual([]);
  });

  it('rejects oversized, truncated and invalid streams without publishing partial objects', async () => {
    const before = staged();
    await expect(storeBlob([Buffer.alloc(5)], { maxBytes: 4 })).rejects.toMatchObject({ code: 'BLOB_TOO_LARGE' });
    await expect(storeBlob([Buffer.alloc(3)], { expectedSize: 4 })).rejects.toMatchObject({ code: 'BLOB_TRUNCATED' });
    await expect(storeBlob([Buffer.alloc(5)], { expectedSize: 4 })).rejects.toMatchObject({ code: 'BLOB_TRUNCATED' });
    await expect(storeBlob(['unsafe text'] as never)).rejects.toMatchObject({ code: 'BLOB_INVALID' });
    await expect(storeBlob([], { maxBytes: MAX_ARCHIVE_BYTES + 1 })).rejects.toThrow('limit');
    expect(staged()).toEqual(before);
    expect(() => readBlob({ sha256: '../escape', size: 0 })).toThrow('BLOB_INVALID');
  });

  it('cancels a stalled source without waiting for its iterator or retaining the staging file', async () => {
    const before = staged(); const controller = new AbortController();
    let started!: () => void; const gate = new Promise<void>(done => { started = done; });
    let late!: (result: IteratorResult<Uint8Array>) => void;
    const end = vi.fn(() => new Promise<IteratorResult<Uint8Array>>(() => undefined));
    const stream = { [Symbol.asyncIterator]: () => ({ next: () => { started(); return new Promise<IteratorResult<Uint8Array>>(done => { late = done; }); }, return: end }) };
    const write = storeBlob(stream, { signal: controller.signal }); await gate; controller.abort();
    await expect(write).rejects.toMatchObject({ name: 'AbortError' }); expect(end).toHaveBeenCalledOnce(); expect(staged()).toEqual(before);
    late({ done: false, value: Buffer.from('late bytes') }); await new Promise<void>(done => setImmediate(done));
    expect(staged()).toEqual(before);
  });

  it('retains originals on parse failure and binds successful content in the cursor transaction', async () => {
    const key = identity(); const bytes = Buffer.from('Subject: café\r\n\r\nraw binary \x00');
    const id = await captureOriginal(key, [bytes]);
    markArchiveParseFailure(key.accountId, id, 'MIME_PARSE_FAILED');
    closeDatabase(); await initDatabase();
    expect(readOriginal(key.accountId, id)).toEqual(bytes);
    expect(inspectSourceArchive(key.accountId, id)).toMatchObject({ availability: 'available', parseStatus: 'failed', diagnostic: 'MIME_PARSE_FAILED', provenance: 'provider-original' });
    const attachment = Buffer.from([0, 255, 14]); await captureArchivePart(key.accountId, id, '../../unsafe-filename', [attachment]);
    expect(readArchivePart(key.accountId, id, '../../unsafe-filename')).toEqual(attachment);
    const email = upsertEmail({ accountId: key.accountId, providerMessageId: 'fixture', from: { address: '' }, to: [], subject: 'fixture', date: '2026-12-08T00:00:00Z' });
    expect(() => commitSourceArchive(key.accountId, id, email.id)).toThrow('transaction');
    expect(() => commitFolderPage(key.accountId, 'INBOX', 0, { kind: 'imap', uidValidity: '1', lastUid: 1 }, () => {
      commitSourceArchive(key.accountId, id, email.id); throw new Error('synthetic disk failure');
    })).toThrow('synthetic disk failure');
    expect(getFolderCursor(key.accountId, 'INBOX')).toBeNull(); expect(inspectSourceArchive(key.accountId, id).parseStatus).toBe('failed');
    commitFolderPage(key.accountId, 'INBOX', 0, { kind: 'imap', uidValidity: '1', lastUid: 1 }, () => commitSourceArchive(key.accountId, id, email.id));
    expect(listSourceArchives(key.accountId, { emailId: email.id }).items[0]).toMatchObject({ id, parseStatus: 'parsed', diagnostic: null });
  });

  it('never treats missing or corrupt files as complete and refuses symlink and hardlink substitution', async () => {
    const key = identity(); const bytes = Buffer.from('unique corruption fixture'); const id = await captureOriginal(key, [bytes]);
    const target = file(hash(bytes)); writeFileSync(target, Buffer.alloc(bytes.length, 1));
    expect(inspectSourceArchive(key.accountId, id).availability).toBe('corrupt');
    await expect(captureOriginal(key, [bytes])).rejects.toMatchObject({ code: 'BLOB_CORRUPT' });
    unlinkSync(target); expect(inspectSourceArchive(key.accountId, id).availability).toBe('missing');
    await captureOriginal(key, [bytes]); expect(inspectSourceArchive(key.accountId, id).availability).toBe('available');
    const elsewhere = join(root, 'external'); writeFileSync(elsewhere, bytes, { mode: 0o600 });
    unlinkSync(target); symlinkSync(elsewhere, target); expect(() => readOriginal(key.accountId, id)).toThrow('BLOB_UNAVAILABLE');
    unlinkSync(target); linkSync(elsewhere, target); expect(() => readOriginal(key.accountId, id)).toThrow('BLOB_UNAVAILABLE');
    unlinkSync(target);
  });

  it('preserves distinct original versions and reconstructed provenance without conflation', async () => {
    const key = identity(); const a = await captureOriginal(key, [Buffer.from('original one')]);
    const b = await captureOriginal(key, [Buffer.from('original two')]);
    const c = await captureOriginal({ ...key, remoteId: 'reconstructed' }, [Buffer.from('constructed')], { provenance: 'reconstructed' });
    expect(a).not.toBe(b);
    const first = listSourceArchives(key.accountId, { limit: 2 }); expect(first.nextAfterId).toBe(b);
    expect(listSourceArchives(key.accountId, { afterId: first.nextAfterId! }).items[0]).toMatchObject({ id: c, provenance: 'reconstructed' });
    await expect(captureOriginal(key, [Buffer.from('original one')], { provenance: 'reconstructed' })).rejects.toThrow('BLOB_INVALID');
  });

  it('enforces account grants and stops a revoked writer before it publishes bytes or metadata', async () => {
    const key = identity(); const other = identity(); const id = await captureOriginal(key, [Buffer.from('private original')]);
    const reader = issueAccessGrant({ label: 'reader', accountIds: [other.accountId], capabilities: ['read'] });
    await withAccessToken(reader.token, () => withAccount(other.accountId, async () => {
      for (const accountId of [key.accountId, other.accountId]) expect(() => readOriginal(accountId, id)).toThrow('Access denied');
      await expect(captureOriginal(other, [Buffer.from('denied')])).rejects.toThrow('Access denied');
    }));
    const writer = issueAccessGrant({ label: 'writer', accountIds: [other.accountId], capabilities: ['read', 'sync'] });
    const before = staged();
    await expect(withAccessToken(writer.token, () => withAccount(other.accountId, () => captureOriginal(other, (async function* () {
      yield Buffer.from('first'); revokeAccessGrant(writer.grant.id); yield Buffer.from('must not persist');
    })())))).rejects.toThrow('Access denied');
    expect(listSourceArchives(other.accountId).items).toEqual([]); expect(staged()).toEqual(before);
  });

  it('recovers after SIGKILL during a real write without a final blob, manifest or cursor', async () => {
    const key = { ...identity(), remoteId: 'crash' }; const before = staged();
    const child = fork('tests/helpers/archive-crash-worker.ts', [String(key.accountId)], {
      execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { PATH: process.env.PATH, HOME: root, INTENTMAIL_DB_PATH: join(root, 'mail.db') },
    }); children.add(child);
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 10000);
    let receipt: { kind: string; row: { expires_at: number } };
    try { receipt = (await once(child, 'message', { signal: controller.signal }))[0]; } finally { clearTimeout(timer); }
    expect(receipt.kind).toBe('partial'); expect(staged().length).toBe(before.length + 1);
    const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
    expect(listSourceArchives(key.accountId).items).toEqual([]); expect(getFolderCursor(key.accountId, 'INBOX')).toBeNull();
    closeDatabase(); await initDatabase();
    await new Promise(done => setTimeout(done, Math.max(0, receipt.row.expires_at - Date.now() + 10)));
    const original = Buffer.concat([Buffer.alloc(128, 1), Buffer.alloc(128, 2)]);
    const id = await runAccountSync(key.accountId, () => captureOriginal(key, [original], { expectedSize: 256 }));
    expect(readOriginal(key.accountId, id)).toEqual(original);
    expect(getDatabase().prepare('SELECT COUNT(*) n FROM archive_sources WHERE account_id=?').get(key.accountId)).toEqual({ n: 1 });
  }, 15000);
});
