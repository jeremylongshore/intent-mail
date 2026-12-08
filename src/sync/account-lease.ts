import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { getDatabase } from '../storage/database.js';
import { guardAccount, guardStorageCapability } from '../security/storage-scope.js';

/** Shared by every process using the same archive database. IDLE sockets are separate. */
export const MAX_ACTIVE_SYNCS = 3;
const LEASE_MS = 30_000;
const TURN_MS = 120_000;
export class SyncAdmissionError extends Error {
  constructor(readonly code: 'SYNC_IN_PROGRESS' | 'SYNC_CAPACITY' | 'SYNC_DEFERRED' | 'SYNC_LEASE_LOST' | 'SYNC_SCOPE_UNAVAILABLE', readonly retryAt?: number) {
    super(code === 'SYNC_LEASE_LOST' ? 'Sync worker no longer owns this account' : 'Account sync cannot start now');
  }
}
export interface SyncLease { accountId: number; owner: string; epoch: number }
interface LeaseContext { lease: SyncLease; signal: AbortSignal; deadlineAt?: number }
const context = new AsyncLocalStorage<LeaseContext>();

/** Atomic admission precedes remote reads. Epochs survive release, timeout and process death. */
export function acquireSyncLease(accountId: number, leaseMs = LEASE_MS): SyncLease {
  guardAccount(accountId); guardStorageCapability('sync');
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 100 || leaseMs > LEASE_MS) throw new RangeError('Invalid sync lease duration');
  const db = getDatabase();
  if (db.inTransaction) throw new Error('Sync admission requires its own transaction');
  return db.transaction(() => {
    const now = Date.now();
    const account = db.prepare('SELECT is_active FROM accounts WHERE id=?').get(accountId) as { is_active: number } | undefined;
    if (!account?.is_active) throw new SyncAdmissionError('SYNC_SCOPE_UNAVAILABLE');
    db.prepare('INSERT OR IGNORE INTO sync_schedule(account_id) VALUES(?)').run(accountId);
    const row = db.prepare('SELECT epoch,owner,expires_at,next_attempt_at FROM sync_schedule WHERE account_id=?').get(accountId) as {
      epoch: number; owner: string | null; expires_at: number; next_attempt_at: number;
    };
    if (row.owner && row.expires_at > now) throw new SyncAdmissionError('SYNC_IN_PROGRESS', row.expires_at);
    if (row.next_attempt_at > now) throw new SyncAdmissionError('SYNC_DEFERRED', row.next_attempt_at);
    const active = db.prepare('SELECT COUNT(*) count FROM sync_schedule WHERE owner IS NOT NULL AND expires_at>?').get(now) as { count: number };
    if (active.count >= MAX_ACTIVE_SYNCS) throw new SyncAdmissionError('SYNC_CAPACITY');
    const lease = { accountId, owner: randomUUID(), epoch: row.epoch + 1 };
    if (!Number.isSafeInteger(lease.epoch)) throw new SyncAdmissionError('SYNC_LEASE_LOST');
    db.prepare('UPDATE sync_schedule SET owner=?,epoch=?,expires_at=?,last_started_at=? WHERE account_id=?')
      .run(lease.owner, lease.epoch, now + leaseMs, now, accountId);
    return lease;
  }).immediate();
}

export function renewSyncLease(lease: SyncLease): boolean {
  const now = Date.now();
  return getDatabase().prepare(`UPDATE sync_schedule SET expires_at=?
    WHERE account_id=? AND owner=? AND epoch=? AND expires_at>?`)
    .run(now + LEASE_MS, lease.accountId, lease.owner, lease.epoch, now).changes === 1;
}

/** A stale owner's cleanup cannot release a successor or overwrite its retry deadline. */
export function releaseSyncLease(lease: SyncLease, retryAt = 0): void {
  if (!Number.isSafeInteger(retryAt) || retryAt < 0) throw new RangeError('Invalid sync retry deadline');
  getDatabase().prepare(`UPDATE sync_schedule SET owner=NULL,expires_at=0,next_attempt_at=?
    WHERE account_id=? AND owner=? AND epoch=?`).run(retryAt, lease.accountId, lease.owner, lease.epoch);
}

/** Must run inside the transaction that advances a cursor or discovery job. */
export function assertSyncLease(accountId: number): void {
  guardAccount(accountId);
  const current = context.getStore();
  const row = getDatabase().prepare('SELECT owner,epoch,expires_at FROM sync_schedule WHERE account_id=?')
    .get(accountId) as { owner: string | null; epoch: number; expires_at: number } | undefined;
  if (!current) {
    // Trusted maintenance and migrations can write when no collector owns the account.
    if (row?.owner && row.expires_at > Date.now()) throw new SyncAdmissionError('SYNC_IN_PROGRESS', row.expires_at);
    return;
  }
  current.signal.throwIfAborted();
  if (current.deadlineAt !== undefined && Date.now() >= current.deadlineAt) throw new DOMException('Account sync deadline exceeded', 'TimeoutError');
  if (current.lease.accountId !== accountId || row?.owner !== current.lease.owner ||
      row?.epoch !== current.lease.epoch || row.expires_at <= Date.now()) throw new SyncAdmissionError('SYNC_LEASE_LOST');
}

export function currentSyncSignal(): AbortSignal | undefined {
  const current = context.getStore();
  if (current) assertSyncLease(current.lease.accountId);
  return current?.signal;
}

/** Scoped context also fences promises that settle after their worker deadline. */
export function withSyncLease<T>(lease: SyncLease, signal: AbortSignal, operation: () => T, deadlineAt?: number): T {
  return context.run({ lease, signal, deadlineAt }, operation);
}

export interface SyncTurnOptions { signal?: AbortSignal; maxElapsedMs?: number }
export async function runAccountSync<T>(accountId: number, operation: (signal: AbortSignal) => Promise<T>, options: SyncTurnOptions = {}): Promise<T> {
  const budget = options.maxElapsedMs ?? TURN_MS;
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > 300_000) throw new RangeError('Invalid sync turn budget');
  options.signal?.throwIfAborted();
  const lease = acquireSyncLease(accountId);
  const deadlineAt = Date.now() + budget;
  const controller = new AbortController();
  const parentAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', parentAbort, { once: true });
  if (options.signal?.aborted) parentAbort();
  const deadline = setTimeout(() => controller.abort(new DOMException('Account sync deadline exceeded', 'TimeoutError')), budget);
  const heartbeat = setInterval(() => {
    try { if (!renewSyncLease(lease)) controller.abort(new SyncAdmissionError('SYNC_LEASE_LOST')); }
    catch { controller.abort(new SyncAdmissionError('SYNC_LEASE_LOST')); }
  }, LEASE_MS / 3);
  let retryAt = 0;
  let abort: () => void = () => undefined;
  try {
    return await withSyncLease(lease, controller.signal, async () => {
      assertSyncLease(accountId);
      const cancelled = new Promise<never>((_, reject) => {
        abort = () => reject(controller.signal.reason);
        controller.signal.addEventListener('abort', abort, { once: true });
      });
      const work = operation(controller.signal).then(value => { assertSyncLease(accountId); return value; });
      return Promise.race([work, cancelled]);
    }, deadlineAt);
  } catch (error) {
    // Only structured deadlines are persisted. Provider bodies and exception text never enter this table.
    const candidate = error instanceof Error && 'retryAt' in error ? error.retryAt : undefined;
    if (typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate > Date.now()) retryAt = candidate;
    throw error;
  } finally {
    clearTimeout(deadline); clearInterval(heartbeat);
    controller.signal.removeEventListener('abort', abort);
    options.signal?.removeEventListener('abort', parentAbort);
    releaseSyncLease(lease, retryAt);
  }
}
