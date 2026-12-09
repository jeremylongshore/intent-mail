import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

const temp = mkdtempSync(join(tmpdir(), 'intentmail-artifacts-'));
const oldMask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(temp, 'archive', 'mail.db');
const { initDatabase, getDatabase, closeDatabase } = await import('./database.js');
const { runMigrations } = await import('./migrations.js');
const { extractAttachment, getEmailBasedPath } = await import('./services/attachment-liberation.js');
const { cacheAttachment } = await import('./services/attachment-cache.js');
const { stageForDeletion } = await import('./services/deletion-staging.js');
const { DATA_DIR, EXPORTS_DIR, INDEXES_DIR } = await import('../config.js');
const { initDuckDB, closeDuckDB, runDuckDB, queryDuckDB } = await import('../analytics/duckdb.js');
const { exportEmailsToParquet, exportAttachmentsToParquet } = await import('../analytics/parquet-export.js');

beforeAll(async () => {
  await initDatabase(); runMigrations();
  getDatabase().exec(`
    INSERT INTO accounts (id, provider, backend, email) VALUES (1, 'gmail', 'gmail-api', 'one@example.invalid');
    INSERT INTO emails (id, account_id, provider_message_id, from_address, to_addresses, subject, date)
      VALUES (1, 1, 'synthetic-1', 'sender@example.invalid', '["one@example.invalid"]', 'Synthetic mail', '2026-01-01T00:00:00Z');
    INSERT INTO attachments (id, email_id, filename, mime_type, size_bytes)
      VALUES (1, 1, 'fixture.txt', 'text/plain', 7), (2, 1, 'cache.txt', 'text/plain', 7);
  `);
  await initDuckDB();
  await runDuckDB(`INSERT INTO emails_analytics (id, account_id, provider_message_id, from_address, subject, date)
    VALUES (1, 1, 'fixture-1', 'sender@example.invalid', 'one', '2026-01-01'),
           (2, 2, 'fixture-2', 'sender@example.invalid', 'two', '2026-01-01')`);
  await runDuckDB(`INSERT INTO attachments_analytics (id, email_id, account_id, filename, mime_type, size_bytes)
    VALUES (1, 1, 1, 'one.txt', 'text/plain', 3), (2, 2, 2, 'two.txt', 'text/plain', 3)`);
});
afterAll(async () => {
  await closeDuckDB(); closeDatabase(); process.umask(oldMask);
  rmSync(temp, { recursive: true, force: true });
});

function expectPrivate(file: string): void {
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
}

describe('mail artifact writers use private storage', () => {
  it('does not publish a late cache write after its attachment was removed', async () => {
    const db = getDatabase();
    db.prepare('INSERT INTO attachments (id,email_id,filename,mime_type,size_bytes) VALUES (3,1,?,?,7)')
      .run('late-cache.txt', 'text/plain');
    const directory = join(DATA_DIR, 'attachment-cache');
    const pending = cacheAttachment(3, Buffer.from('fixture').toString('base64'));
    const before = readdirSync(directory);
    db.prepare('DELETE FROM attachments WHERE id=3').run();
    await expect(pending).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' });
    expect(readdirSync(directory)).toEqual(before);
    expect(db.prepare('SELECT * FROM attachments WHERE id=3').get()).toBeUndefined();
  });

  it('stores real attachment extraction and cache output privately', async () => {
    const original = await extractAttachment(1, Buffer.from('fixture'));
    expectPrivate(original.localPath);
    expect(original.localPath.startsWith(join(DATA_DIR, 'blobs'))).toBe(true);
    expect(readFileSync(original.localPath, 'utf8')).toBe('fixture');
    const cached = await cacheAttachment(2, Buffer.from('fixture').toString('base64'));
    expectPrivate(cached);
    expect(cached.startsWith(join(DATA_DIR, 'attachment-cache'))).toBe(true);
  });

  it('does not allow attachment filenames to escape their private view directory', () => {
    for (const name of ['../escape', '/tmp/escape', 'nested/file', 'nested\\file', '..']) {
      expect(() => getEmailBasedPath(DATA_DIR, 1, '2026-01-01', name)).toThrow('filename');
    }
  });

  it('writes local deletion recovery snapshots privately without provider calls', () => {
    expect(stageForDeletion([1], { backupMime: true })).toEqual({ staged: 1, errors: [] });
    const row = getDatabase().prepare('SELECT deletion_backup_path AS path FROM emails WHERE id = 1').get() as { path: string };
    expectPrivate(row.path);
    expect(row.path.startsWith(join(DATA_DIR, 'deletion-backups'))).toBe(true);
  });

  it('keeps real DuckDB files and filtered Parquet exports private', async () => {
    const output = join(EXPORTS_DIR, "quoted'fixture.parquet");
    const result = await exportEmailsToParquet(output, 1);
    expect(result.error).toBeUndefined(); expect(result.success).toBe(true); expect(result.rowCount).toBe(1);
    expectPrivate(output); expectPrivate(join(INDEXES_DIR, 'analytics.duckdb'));
    const rows = await queryDuckDB<{ account_id: number }>('SELECT account_id FROM read_parquet(?)', [output]);
    expect(rows).toEqual([{ account_id: 1 }]);
    const wal = join(INDEXES_DIR, 'analytics.duckdb.wal');
    if (existsSync(wal)) expectPrivate(wal);
  });

  it('exports only the selected account attachments with a JSON-safe count', async () => {
    const output = join(EXPORTS_DIR, 'attachments.parquet');
    const result = await exportAttachmentsToParquet(output, 2);
    expect(result.error).toBeUndefined(); expect(result.success).toBe(true);
    expect(JSON.parse(JSON.stringify(result)).rowCount).toBe(1); expectPrivate(output);
    expect(await queryDuckDB('SELECT account_id, filename FROM read_parquet(?)', [output]))
      .toEqual([{ account_id: 2, filename: 'two.txt' }]);
  });

  it('does not create misleading empty exports for either data type', async () => {
    for (const [name, exporter] of [['emails', exportEmailsToParquet], ['attachments', exportAttachmentsToParquet]] as const) {
      const output = join(EXPORTS_DIR, `empty-${name}.parquet`);
      const result = await exporter(output, 999);
      expect(result.success).toBe(false); expect(result.rowCount).toBe(0);
      expect(existsSync(output)).toBe(false);
    }
  });

  it('refuses Parquet output symlinks without touching their targets', async () => {
    const dir = join(DATA_DIR, 'bad-export'); mkdirSync(dir, { mode: 0o700 });
    const target = join(temp, 'must-not-be-created');
    symlinkSync(target, join(dir, 'fixture.parquet'));
    const result = await exportEmailsToParquet(join(dir, 'fixture.parquet'), 1);
    expect(result.success).toBe(false); expect(result.error).toContain('symlink');
    expect(existsSync(target)).toBe(false);
  });
});
