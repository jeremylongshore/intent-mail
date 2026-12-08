import { z } from 'zod';
import { getDatabase } from '../database.js';
import { guardAccount, guardStorageCapability } from '../../security/storage-scope.js';
import { requireIngestionPolicy } from '../../security/content-policy.js';
import { StorageError } from '../../types/storage.js';
import { assertSyncLease } from '../../sync/account-lease.js';

export const ImapJobSchema = z.object({
  cycle: z.string().uuid(), folders: z.array(z.string().min(1).max(2048)).max(10000),
  index: z.number().int().nonnegative(), failed: z.number().int().nonnegative(),
  selection: z.string(), phase: z.enum(['sync', 'ready']),
});
export type ImapJob = z.infer<typeof ImapJobSchema>;
export interface VersionedImapJob { revision: number; state: ImapJob }
export function readImapJob(accountId: number): VersionedImapJob | null {
  guardAccount(accountId);
  const row = getDatabase().prepare('SELECT revision,state_json FROM imap_sync_jobs WHERE account_id=?').get(accountId) as { revision: number; state_json: string } | undefined;
  return row ? { revision: row.revision, state: ImapJobSchema.parse(JSON.parse(row.state_json)) } : null;
}
export function writeImapJob(accountId: number, expected: number, state: ImapJob): void {
  guardAccount(accountId); guardStorageCapability('sync'); requireIngestionPolicy(accountId);
  const db = getDatabase();
  if (!db.inTransaction) throw new StorageError('IMAP job requires transaction', 'NESTED_SYNC_PAGE');
  assertSyncLease(accountId);
  const account = db.prepare('SELECT backend,is_active FROM accounts WHERE id=?').get(accountId) as { backend: string; is_active: number } | undefined;
  if (account?.backend !== 'imap' || !account.is_active) throw new StorageError('IMAP account unavailable', 'SYNC_SCOPE_UNAVAILABLE');
  if ((readImapJob(accountId)?.revision ?? 0) !== expected) throw new StorageError('IMAP job changed during fetch', 'CURSOR_CONFLICT');
  if (!Number.isSafeInteger(expected + 1) || expected < 0) throw new StorageError('Invalid revision', 'INVALID_CURSOR_REVISION');
  db.prepare(`INSERT INTO imap_sync_jobs(account_id,revision,state_json) VALUES(?,?,?)
    ON CONFLICT(account_id) DO UPDATE SET revision=excluded.revision,state_json=excluded.state_json`)
    .run(accountId, expected + 1, JSON.stringify(ImapJobSchema.parse(state)));
}
export function commitImapJob<T>(accountId: number, expected: number, state: ImapJob, apply: () => T): T {
  const db = getDatabase();
  if (db.inTransaction || Object.prototype.toString.call(apply) === '[object AsyncFunction]') throw new StorageError('IMAP job needs owned transaction', 'NESTED_SYNC_PAGE');
  return db.transaction(() => {
    writeImapJob(accountId, expected, state); const result = apply();
    assertSyncLease(accountId);
    if (result !== null && (typeof result === 'object' || typeof result === 'function') && 'then' in result) throw new StorageError('IMAP writes must be synchronous', 'ASYNC_SYNC_PAGE');
    return result;
  }).immediate();
}
export interface ImapFolderCoverage {
  folderId: string; selected: boolean;
  status: 'pending' | 'partial' | 'complete' | 'excluded' | 'missing' | 'failed';
  reason?: string; completedAt?: string;
}
export function imapCoverage(accountId: number): ImapFolderCoverage[] {
  guardAccount(accountId);
  const rows = getDatabase().prepare(`SELECT i.folder_id,f.selected,i.status,i.reason,i.completed_at FROM imap_folder_inventory i
    JOIN mail_folders f USING(account_id,folder_id) WHERE i.account_id=? ORDER BY i.folder_id`).all(accountId) as Array<{
      folder_id: string; selected: number; status: ImapFolderCoverage['status']; reason: string | null; completed_at: string | null;
    }>;
  return rows.map(r => ({ folderId: r.folder_id, selected: !!r.selected, status: r.status,
    ...(r.reason ? { reason: r.reason } : {}), ...(r.completed_at ? { completedAt: r.completed_at } : {}) }));
}
