import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const root = mkdtempSync(join(tmpdir(), 'intentmail-runtime-lock-'));
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
try {
  assert.notEqual(process.getuid(), 0);
  const { acquireArchiveFileLock } = await import('/app/dist/storage/file-lock.js');
  const release = await acquireArchiveFileLock(join(root, 'fixture.lock'), 0);
  await assert.rejects(acquireArchiveFileLock(join(root, 'fixture.lock'), 0), { code: 'ARCHIVE_LOCK_UNAVAILABLE' });
  release();
  const next = await acquireArchiveFileLock(join(root, 'fixture.lock'), 0); next();
  const { withAnalyticsArchive } = await import('/app/dist/analytics/archive-session.js');
  const { runDuckDB } = await import('/app/dist/analytics/duckdb.js');
  await withAnalyticsArchive(() => runDuckDB('CREATE TABLE fixture AS SELECT 42 AS value'));
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import { withAnalyticsArchive } from '/app/dist/analytics/archive-session.js';
    import { queryDuckDB } from '/app/dist/analytics/duckdb.js';
    console.log(JSON.stringify(await withAnalyticsArchive(() => queryDuckDB('SELECT value FROM fixture'))));
  `]);
  assert.deepEqual(JSON.parse(stdout), [{ value: 42 }]);
  const { storeBlob, readBlob } = await import('/app/dist/storage/blob-store.js');
  const bytes = Buffer.from('synthetic runtime original');
  assert.deepEqual(readBlob(await storeBlob([bytes])), bytes);
  const { default: Database } = await import('/app/node_modules/better-sqlite3/lib/index.js');
  const sqlite = new Database(':memory:'); assert.deepEqual(sqlite.prepare('SELECT 1 AS value').get(), { value: 1 }); sqlite.close();
  console.log(JSON.stringify({ uid: process.getuid(), lockExclusion: true, nativeProcessHandoff: true, blobRoundtrip: true, sqlite: true }));
} finally { rmSync(root, { recursive: true, force: true }); }
