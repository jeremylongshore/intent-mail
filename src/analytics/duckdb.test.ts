import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { initDuckDB, closeDuckDB, queryDuckDB, runDuckDB, runDuckDBTransaction, getDuckDBVersion } from './duckdb.js';

const dirs: string[] = [];
const originalMask = process.umask();
function dbPath() { const dir = mkdtempSync(join(tmpdir(), 'intentmail-neo-')); dirs.push(dir); return join(dir, 'analytics.duckdb'); }
afterEach(async () => { await closeDuckDB(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true }); process.umask(originalMask); });

describe('Neo analytics binding qualification', () => {
  it('opens the frozen legacy 1.4.4 file without changing mail values or losing attachments', async () => {
    const file = dbPath();
    const compressed = readFileSync(new URL('../../tests/fixtures/legacy-analytics-1.4.4.duckdb.gz', import.meta.url));
    const data = gunzipSync(compressed);
    expect(createHash('sha256').update(data).digest('hex')).toBe('26f3b7495ae529479fbecc56c877d9e641474fe1a9ec7d8eb871804d85445137');
    writeFileSync(file, data, { mode: 0o600 });
    await initDuckDB(file);
    expect(await getDuckDBVersion()).toBe('v1.4.4');
    expect(await queryDuckDB('SELECT id, subject, date, labels, is_read, size_bytes FROM emails_analytics')).toEqual([
      { id: 1, subject: 'Legacy 日本語', date: new Date('2026-01-02T03:04:05Z'), labels: ['INBOX', 'Project'], is_read: true, size_bytes: 42 },
    ]);
    expect(await queryDuckDB('SELECT email_id, filename FROM attachments_analytics')).toEqual([{ email_id: 1, filename: 'fixture.txt' }]);
    await runDuckDB('UPDATE emails_analytics SET subject = ? WHERE id = ?', ["Updated ' 日本語", 1]);
    await closeDuckDB(); await initDuckDB(file);
    expect(await queryDuckDB('SELECT subject FROM emails_analytics')).toEqual([{ subject: "Updated ' 日本語" }]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('binds dates, labels, nulls, booleans, binary and exact big integers without SQL interpolation', async () => {
    await initDuckDB(dbPath());
    const date = new Date('2026-01-02T03:04:05Z');
    const rows = await queryDuckDB('SELECT ?::VARCHAR AS text, ?::TIMESTAMP AS date, ?::VARCHAR[] AS labels, ?::VARCHAR AS missing, ?::BOOLEAN AS flag, ?::BIGINT AS exact, ?::BLOB AS bytes',
      ["'); DROP TABLE emails_analytics; --", date, ["a'b", '日本語'], undefined, true, 9007199254740993n, Buffer.from('blob')]);
    expect(rows).toEqual([{ text: "'); DROP TABLE emails_analytics; --", date, labels: ["a'b", '日本語'], missing: null, flag: true, exact: 9007199254740993n, bytes: Buffer.from('blob') }]);
    expect(await queryDuckDB('SELECT ?::VARCHAR[] AS labels', [[]])).toEqual([{ labels: [] }]);
    await expect(runDuckDB('SELECT ?', [{ unsupported: true }])).rejects.toThrow('Unsupported DuckDB');
    expect(await queryDuckDB('SELECT COUNT(*) AS n FROM emails_analytics')).toEqual([{ n: 0n }]);
  });

  it('shares initialization, reports failures, and permits a clean retry', async () => {
    const file = dbPath(); writeFileSync(file, 'not a DuckDB database', { mode: 0o600 });
    await expect(initDuckDB(file)).rejects.toThrow(); rmSync(file);
    const first = initDuckDB(file), second = initDuckDB(file);
    expect(await first).toBe(await second);
    await expect(initDuckDB(dbPath())).rejects.toThrow('another path');
    await expect(queryDuckDB('SELECT * FROM nonexistent_table')).rejects.toThrow();
    expect(await queryDuckDB('SELECT 1 AS n')).toEqual([{ n: 1 }]);
  });

  it('rolls back atomically and excludes concurrent operations from a transaction', async () => {
    await initDuckDB(dbPath()); await runDuckDB('CREATE TABLE tx (id INTEGER PRIMARY KEY)');
    const tx = runDuckDBTransaction([{ sql: 'INSERT INTO tx VALUES (?)', params: [1] }, { sql: 'INSERT INTO tx VALUES (?)', params: [2] }]);
    const read = queryDuckDB('SELECT id FROM tx ORDER BY id');
    await tx; expect(await read).toEqual([{ id: 1 }, { id: 2 }]);
    const failed = runDuckDBTransaction([{ sql: 'INSERT INTO tx VALUES (3)' }, { sql: 'INSERT INTO tx VALUES (1)' }]);
    const outside = runDuckDB('INSERT INTO tx VALUES (4)');
    await expect(failed).rejects.toThrow(); await outside;
    expect(await queryDuckDB('SELECT id FROM tx ORDER BY id')).toEqual([{ id: 1 }, { id: 2 }, { id: 4 }]);
  });

  it('waits for queued writes before shutdown and persists them across reopening', async () => {
    const file = dbPath(); await initDuckDB(file);
    const write = runDuckDB('CREATE TABLE durable AS SELECT 42 AS value');
    const closing = closeDuckDB(); await Promise.all([write, closing]);
    await initDuckDB(file);
    expect(await queryDuckDB('SELECT value FROM durable')).toEqual([{ value: 42 }]);
  });
});
