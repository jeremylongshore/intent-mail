import { getDatabase } from '../storage/database.js';
import { AccessDeniedError } from '../security/access.js';
import { guardAccount, guardStorageCapability } from '../security/storage-scope.js';
import { resetSyncFailure } from './failure-policy.js';
import { assertSyncLease, recordSyncTurnFailure } from './account-lease.js';

/** Only deterministic item failures enter quarantine; never save provider error text. */
const reasons = new Set(['INCOMPLETE_MESSAGE', 'INVALID_MESSAGE_DATE', 'INVALID_MESSAGE_CHARSET',
  'TRUNCATED_MESSAGE_BODY', 'MESSAGE_ID_MISMATCH', 'MESSAGE_IDENTITY_MISMATCH', 'INVALID_BODY_TYPE',
  'MESSAGE_TOO_LARGE', 'TRUNCATED_MESSAGE', 'INVALID_MESSAGE_STRUCTURE', 'INVALID_ATTACHMENT_METADATA']);
export interface SyncItem { accountId: number; folderId: string; epoch: string; remoteId: string }
export interface QuarantinedItem extends SyncItem {
  id: number; reason: string; attempts: number; status: 'blocked' | 'retry' | 'resolved';
  firstFailedAt: number; lastFailedAt: number; resolvedAt: number | null;
  resolution: 'stored' | 'absent' | 'superseded' | null;
}
export class SyncItemQuarantinedError extends Error {
  readonly code = 'SYNC_ITEM_QUARANTINED';
  constructor() { super('A failed message needs explicit retry; the folder checkpoint is retained'); }
}
const columns = `id,account_id AS accountId,folder_id AS folderId,epoch,remote_id AS remoteId,
  reason,attempts,status,first_failed_at AS firstFailedAt,last_failed_at AS lastFailedAt,
  resolved_at AS resolvedAt,resolution`;
const key = (item: SyncItem) => [item.accountId, item.folderId, item.epoch, item.remoteId];
const where = 'account_id=? AND folder_id=? AND epoch=? AND remote_id=?';
function writable(item: SyncItem): void {
  guardAccount(item.accountId); guardStorageCapability('sync'); assertSyncLease(item.accountId);
}

/** A successful read does NOT clear a failure: only its durable page commit may do so. */
export async function readSyncItem<T>(item: SyncItem, read: () => Promise<T>, reason: (error: unknown) => string | undefined): Promise<T> {
  writable(item);
  const db = getDatabase();
  const row = db.prepare(`SELECT status FROM sync_quarantine WHERE ${where}`).get(...key(item)) as { status: string } | undefined;
  if (row?.status === 'blocked') throw new SyncItemQuarantinedError();
  try { return await read(); }
  catch (error) {
    writable(item); // A revoked/stale worker cannot record a failure after losing ownership.
    const code = reason(error);
    if (code && reasons.has(code)) {
      db.transaction(() => {
        writable(item);
        const now = Date.now();
        db.prepare(`INSERT INTO sync_quarantine(account_id,folder_id,epoch,remote_id,reason,status,first_failed_at,last_failed_at)
          VALUES(?,?,?,?,?,'blocked',?,?) ON CONFLICT(account_id,folder_id,epoch,remote_id) DO UPDATE SET
          reason=excluded.reason,status='blocked',attempts=attempts+1,last_failed_at=excluded.last_failed_at,
          resolved_at=NULL,resolution=NULL`).run(...key(item), code, now, now);
      }).immediate();
      recordSyncTurnFailure(new SyncItemQuarantinedError());
    }
    throw error;
  }
}

/** Must share the transaction that commits content, absence, or a replaced source epoch. */
export function resolveSyncItem(item: SyncItem, resolution: NonNullable<QuarantinedItem['resolution']>): void {
  writable(item);
  const db = getDatabase();
  if (!db.inTransaction) throw new Error('Quarantine resolution requires a page transaction');
  db.prepare(`UPDATE sync_quarantine SET status='resolved',resolved_at=?,resolution=? WHERE ${where} AND status='retry'`)
    .run(Date.now(), resolution, ...key(item));
}

/** An explicit retry can acknowledge a folder that discovery proves is outside the current scope. */
export function resolveRetiredSyncItems(accountId: number, folderId: string): void {
  writable({ accountId, folderId, epoch: '', remoteId: '' });
  const db = getDatabase();
  if (!db.inTransaction) throw new Error('Quarantine resolution requires a page transaction');
  db.prepare(`UPDATE sync_quarantine SET status='resolved',resolved_at=?,resolution='superseded'
    WHERE account_id=? AND folder_id=? AND status='retry'`).run(Date.now(), accountId, folderId);
}

/** Keyset pagination prevents silently truncating the failed-item inventory. */
export function listSyncFailures(accountId: number, options: { afterId?: number; limit?: number; includeResolved?: boolean } = {}) {
  guardAccount(accountId); guardStorageCapability('read');
  const { afterId = 0, limit = 100, includeResolved = false } = options;
  if (!Number.isSafeInteger(afterId) || afterId < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new RangeError('Invalid failure list limits');
  const rows = getDatabase().prepare(`SELECT ${columns} FROM sync_quarantine WHERE account_id=? AND id>?
    ${includeResolved ? '' : "AND status<>'resolved'"} ORDER BY id LIMIT ?`).all(accountId, afterId, limit + 1) as QuarantinedItem[];
  return { items: rows.slice(0, limit), nextAfterId: rows.length > limit ? rows[limit - 1].id : null };
}

/** Queue an idempotent retry for the next normal sync; never bypass provider backoff or advance a cursor. */
export function retrySyncItem(accountId: number, id: number): QuarantinedItem {
  guardAccount(accountId); guardStorageCapability('sync');
  if (!Number.isSafeInteger(id) || id < 1) throw new AccessDeniedError();
  const db = getDatabase();
  return db.transaction(() => {
    assertSyncLease(accountId); // No operator mutation can race the account's running page.
    const row = db.prepare(`SELECT ${columns} FROM sync_quarantine WHERE account_id=? AND id=?`).get(accountId, id) as QuarantinedItem | undefined;
    if (!row) throw new AccessDeniedError(); // Foreign and nonexistent IDs are indistinguishable.
    if (row.status === 'blocked') db.prepare("UPDATE sync_quarantine SET status='retry' WHERE account_id=? AND id=?").run(accountId, id);
    if (row.status !== 'resolved') resetSyncFailure(accountId, true);
    return { ...row, status: row.status === 'blocked' ? 'retry' : row.status };
  }).immediate();
}

export function pendingSyncRetries(accountId: number, folderId: string, epoch: string | undefined, limit: number): QuarantinedItem[] {
  guardAccount(accountId); guardStorageCapability('sync');
  return getDatabase().prepare(`SELECT ${columns} FROM sync_quarantine
    WHERE account_id=? AND folder_id=? AND (? IS NULL OR epoch=?) AND status='retry' ORDER BY id LIMIT ?`)
    .all(accountId, folderId, epoch ?? null, epoch ?? null, limit) as QuarantinedItem[];
}
export function hasSyncFailures(accountId: number): boolean {
  guardAccount(accountId); guardStorageCapability('read');
  return !!getDatabase().prepare("SELECT 1 FROM sync_quarantine WHERE account_id=? AND status<>'resolved' LIMIT 1").get(accountId);
}
