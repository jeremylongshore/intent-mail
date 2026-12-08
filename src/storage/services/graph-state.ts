import { z } from 'zod';
import { getDatabase } from '../database.js';
import { guardAccount, guardStorageCapability } from '../../security/storage-scope.js';
import { requireIngestionPolicy } from '../../security/content-policy.js';
import { StorageError } from '../../types/storage.js';
import { assertSyncLease } from '../../sync/account-lease.js';

const id = z.string().min(1).max(2048);
export const GraphJobSchema = z.object({
  phase: z.enum(['migrate', 'discover', 'sync', 'ready']), cycle: z.string().uuid(),
  migrationAfter: z.number().int().nonnegative(), migrationUntil: z.number().int().nonnegative(),
  queue: z.array(z.object({ parentId: id.nullable(), link: z.string().url().optional() })).max(100000),
  seen: z.array(id).max(100000), folders: z.array(id).max(100000), index: z.number().int().nonnegative(),
  reset: z.boolean(),
  archiveVersion: z.literal(1).optional(),
});
export type GraphJob = z.infer<typeof GraphJobSchema>;
export interface VersionedGraphJob { revision: number; state: GraphJob }
export function readGraphJob(accountId: number): VersionedGraphJob | null {
  guardAccount(accountId);
  const row = getDatabase().prepare('SELECT revision,state_json FROM graph_sync_jobs WHERE account_id=?').get(accountId) as { revision: number; state_json: string } | undefined;
  return row ? { revision: row.revision, state: GraphJobSchema.parse(JSON.parse(row.state_json)) } : null;
}
/** Called inside the same transaction as discovery, identity or folder-page writes. */
export function writeGraphJob(accountId: number, expected: number, state: GraphJob): void {
  guardAccount(accountId); guardStorageCapability('sync'); requireIngestionPolicy(accountId);
  const db = getDatabase();
  if (!db.inTransaction) throw new StorageError('Graph job needs an atomic transaction', 'NESTED_SYNC_PAGE');
  assertSyncLease(accountId);
  const account = db.prepare('SELECT backend,is_active FROM accounts WHERE id=?').get(accountId) as { backend: string; is_active: number } | undefined;
  if (account?.backend !== 'microsoft-graph' || !account.is_active) throw new StorageError('Graph account unavailable', 'SYNC_SCOPE_UNAVAILABLE');
  if ((readGraphJob(accountId)?.revision ?? 0) !== expected) throw new StorageError('Graph job changed during fetch', 'CURSOR_CONFLICT');
  const parsed = GraphJobSchema.parse(state);
  db.prepare(`INSERT INTO graph_sync_jobs(account_id,revision,state_json) VALUES(?,?,?)
    ON CONFLICT(account_id) DO UPDATE SET revision=excluded.revision,state_json=excluded.state_json`)
    .run(accountId, expected + 1, JSON.stringify(parsed));
}
export function commitGraphJob<T>(accountId: number, expected: number, state: GraphJob, apply: () => T): T {
  const db = getDatabase();
  if (db.inTransaction || Object.prototype.toString.call(apply) === '[object AsyncFunction]') throw new StorageError('Graph job requires synchronous owned transaction', 'NESTED_SYNC_PAGE');
  return db.transaction(() => {
    writeGraphJob(accountId, expected, state);
    const result = apply();
    assertSyncLease(accountId);
    if (result && typeof result === 'object' && 'then' in result) throw new StorageError('Graph writes must be synchronous', 'ASYNC_SYNC_PAGE');
    return result;
  }).immediate();
}
