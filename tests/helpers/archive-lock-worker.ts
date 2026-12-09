/** Synthetic cross-process fixture. It touches only the private test directory. */
import { once } from 'node:events';
import { acquireArchiveFileLock } from '../../src/storage/file-lock.js';
import { withAnalyticsArchive } from '../../src/analytics/archive-session.js';
import { queryDuckDB, runDuckDB } from '../../src/analytics/duckdb.js';

const [mode, path] = process.argv.slice(2);
try {
  if (mode === 'lock' || mode === 'probe') {
    const release = await acquireArchiveFileLock(path!, 0);
    process.send?.({ kind: 'held' });
    if (mode === 'lock') await once(process, 'message');
    release();
  } else if (mode === 'analytics') {
    await withAnalyticsArchive(async () => {
      await runDuckDB('CREATE TABLE IF NOT EXISTS session_fixture (value INTEGER)');
      await runDuckDB('INSERT INTO session_fixture VALUES (42)');
      process.send?.({ kind: 'held' });
      await once(process, 'message');
    });
    process.send?.({ kind: 'released' });
    // Remain alive, as a long-running MCP process would after a request.
    await once(process, 'message');
  } else if (mode === 'read') {
    const rows = await withAnalyticsArchive(() => queryDuckDB('SELECT value FROM session_fixture'));
    process.send?.({ kind: 'rows', rows });
  } else throw new Error('Unknown fixture mode');
} catch (error) {
  process.send?.({ kind: 'failed', code: (error as { code?: string }).code });
  process.exitCode = 1;
} finally { process.disconnect?.(); }
