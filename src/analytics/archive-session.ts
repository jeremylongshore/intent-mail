import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import { INDEXES_DIR } from '../config.js';
import { acquireArchiveFileLock } from '../storage/file-lock.js';
import { closeDuckDB } from './duckdb.js';

const context = new AsyncLocalStorage<{ active: boolean }>();
let queue: Promise<unknown> = Promise.resolve();

export function assertAnalyticsSession(): void {
  if (context.getStore()?.active === false) throw new Error('Analytics session has ended');
}

/** Serializes the SQLite snapshot, mirror writes/reads, and native connection close. */
export function withAnalyticsArchive<T>(operation: () => Promise<T>): Promise<T> {
  const existing = context.getStore();
  if (existing) { assertAnalyticsSession(); return operation(); }
  const work = queue.then(async () => {
    const release = await acquireArchiveFileLock(join(INDEXES_DIR, 'analytics.lock'));
    const session = { active: true };
    try {
      return await context.run(session, operation);
    } finally {
      session.active = false;
      // Closing the native instance before releasing the cross-process lock also
      // prevents a long-lived MCP process from pinning DuckDB's file lock forever.
      try { await closeDuckDB(); } finally { release(); }
    }
  });
  queue = work.catch(() => undefined);
  return work;
}
