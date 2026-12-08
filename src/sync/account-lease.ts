import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { getDatabase } from '../storage/database.js';
import { isAccountDisconnected } from '../storage/retention-state.js';
import { guardAccount, guardStorageCapability } from '../security/storage-scope.js';
import { classifySyncFailure, credentialRevision, finishSyncLease, resetSyncFailure, type SyncFailure } from './failure-policy.js';
import { startTurnHealth, finishTurnHealth, type TurnKind, type TurnOutcome } from './turn-health.js';

/** Shared by every process using the same archive database. IDLE sockets are separate. */
export const MAX_ACTIVE_SYNCS = 3;
const LEASE_MS = 30_000;
const TURN_MS = 120_000;
const QUEUE_HEARTBEAT_MS = 100;
const QUEUE_EXPIRY_MS = 10_000;
export class SyncAdmissionError extends Error {
  constructor(readonly code: 'SYNC_IN_PROGRESS' | 'SYNC_CAPACITY' | 'SYNC_DEFERRED' | 'SYNC_BLOCKED' | 'SYNC_LEASE_LOST' | 'SYNC_SCOPE_UNAVAILABLE' | 'SYNC_QUEUE_TIMEOUT', readonly retryAt?: number) {
    super(code === 'SYNC_LEASE_LOST' ? 'Sync worker no longer owns this account' : 'Account sync cannot start now');
  }
}
export interface SyncLease { accountId: number; owner: string; epoch: number; credentialRevision?: string }
interface LeaseContext { lease: SyncLease; signal: AbortSignal; deadlineAt?: number; failure?: SyncFailure | null }
const context = new AsyncLocalStorage<LeaseContext>();

/** Atomic admission precedes remote reads. Epochs survive release, timeout and process death. */
export function acquireSyncLease(accountId: number, leaseMs = LEASE_MS): SyncLease {
  const lease = admit(accountId, leaseMs);
  if (!lease) throw new SyncAdmissionError('SYNC_CAPACITY');
  return lease;
}

/** Returning null commits a queued request; throwing would roll its place back. */
function admit(accountId: number, leaseMs: number, waiter?: string): SyncLease | null {
  guardAccount(accountId); guardStorageCapability('sync');
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 100 || leaseMs > LEASE_MS) throw new RangeError('Invalid sync lease duration');
  const db = getDatabase();
  if (db.inTransaction) throw new Error('Sync admission requires its own transaction');
  const result = db.transaction(() => {
    const now = Date.now();
    const account = db.prepare('SELECT is_active FROM accounts WHERE id=?').get(accountId) as { is_active: number } | undefined;
    if (!account?.is_active) throw new SyncAdmissionError('SYNC_SCOPE_UNAVAILABLE');
    db.prepare('INSERT OR IGNORE INTO sync_schedule(account_id) VALUES(?)').run(accountId);
    const row = db.prepare('SELECT epoch,owner,expires_at,next_attempt_at,blocked_revision,provider_retry_after_at FROM sync_schedule WHERE account_id=?').get(accountId) as {
      epoch: number; owner: string | null; expires_at: number; next_attempt_at: number; blocked_revision: string | null; provider_retry_after_at: number;
    };
    if (row.owner && row.expires_at > now) throw new SyncAdmissionError('SYNC_IN_PROGRESS', row.expires_at);
    const revision = credentialRevision(accountId);
    if (row.blocked_revision !== null) {
      if (row.blocked_revision === revision) return new SyncAdmissionError('SYNC_BLOCKED');
      resetSyncFailure(accountId);
      row.next_attempt_at = row.provider_retry_after_at;
    }
    // Return denials so credential recovery commits even while a provider deadline remains.
    if (row.next_attempt_at > now) return new SyncAdmissionError('SYNC_DEFERRED', row.next_attempt_at);
    db.prepare('DELETE FROM sync_waiters WHERE expires_at<=?').run(now);
    const queued = db.prepare('SELECT owner FROM sync_waiters WHERE account_id=?').get(accountId) as { owner: string } | undefined;
    if (queued && queued.owner !== waiter) throw new SyncAdmissionError('SYNC_IN_PROGRESS');
    if (waiter) db.prepare(`INSERT INTO sync_waiters(account_id,owner,expires_at) VALUES(?,?,?)
      ON CONFLICT(account_id) DO UPDATE SET expires_at=excluded.expires_at WHERE owner=excluded.owner`)
      .run(accountId, waiter, now + QUEUE_EXPIRY_MS);
    const active = db.prepare('SELECT COUNT(*) count FROM sync_schedule WHERE owner IS NOT NULL AND expires_at>?').get(now) as { count: number };
    const slots = MAX_ACTIVE_SYNCS - active.count;
    if (slots <= 0) return null;
    // Reserve the available slots for the oldest live, eligible waiters, even
    // when a newer caller happens to wake first. A hot account cannot cut in.
    const first = db.prepare(`SELECT w.owner FROM sync_waiters w JOIN accounts a ON a.id=w.account_id
      JOIN sync_schedule s ON s.account_id=w.account_id
      WHERE a.is_active=1 AND s.next_attempt_at<=? AND (s.owner IS NULL OR s.expires_at<=?)
      ORDER BY w.id LIMIT ?`).all(now, now, slots) as Array<{ owner: string }>;
    if (waiter ? !first.some(w => w.owner === waiter) : first.length >= slots) return null;
    const lease = { accountId, owner: randomUUID(), epoch: row.epoch + 1, credentialRevision: revision };
    if (!Number.isSafeInteger(lease.epoch)) throw new SyncAdmissionError('SYNC_LEASE_LOST');
    db.prepare('UPDATE sync_schedule SET owner=?,epoch=?,expires_at=?,last_started_at=? WHERE account_id=?')
      .run(lease.owner, lease.epoch, now + leaseMs, now, accountId);
    if (waiter) db.prepare('DELETE FROM sync_waiters WHERE owner=?').run(waiter);
    return lease;
  }).immediate();
  if (result instanceof SyncAdmissionError) throw result;
  return result;
}

function queueDelay(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}
/** A live caller renews its durable FIFO place; killed callers expire without blocking the queue. */
async function awaitSyncLease(accountId: number, options: SyncTurnOptions): Promise<SyncLease> {
  const budget = options.maxQueueWaitMs ?? TURN_MS;
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > 300_000) throw new RangeError('Invalid sync queue budget');
  const until = Date.now() + budget;
  const waiter = randomUUID();
  try {
    for (;;) {
      options.signal?.throwIfAborted();
      if (Date.now() >= until) throw new SyncAdmissionError('SYNC_QUEUE_TIMEOUT');
      const lease = admit(accountId, LEASE_MS, waiter);
      if (lease) return lease;
      const remaining = until - Date.now();
      if (remaining <= 0) throw new SyncAdmissionError('SYNC_QUEUE_TIMEOUT');
      await queueDelay(Math.min(remaining, QUEUE_HEARTBEAT_MS + Math.floor(Math.random() * QUEUE_HEARTBEAT_MS)), options.signal);
    }
  } finally { getDatabase().prepare('DELETE FROM sync_waiters WHERE owner=?').run(waiter); }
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
  finishSyncLease(lease, retryAt ? { code: 'THROTTLED', retryAt } : undefined);
}

function combineFailure(previous: SyncFailure | null | undefined, failure: SyncFailure): SyncFailure {
  const keepPrevious = previous?.blocked || previous?.code === 'THROTTLED' && !failure.blocked || failure.code === 'FAILED' && previous;
  return { ...(keepPrevious ? previous! : failure), retryAt: Math.max(previous?.retryAt ?? 0, failure.retryAt ?? 0) || undefined };
}

/** Folder collectors can report a failure while still making progress in healthy folders. */
export function recordSyncTurnFailure(error: unknown): void {
  const current = context.getStore();
  if (!current) return;
  assertSyncLease(current.lease.accountId);
  const failure = classifySyncFailure(error);
  if (!failure) return;
  current.failure = combineFailure(current.failure, failure);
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

export interface SyncTurnOptions { signal?: AbortSignal; maxElapsedMs?: number; maxQueueWaitMs?: number }
export async function runAccountSync<T>(accountId: number, operation: (signal: AbortSignal) => Promise<T>, options: SyncTurnOptions = {}): Promise<T> {
  return runAccountTurn(accountId, operation, options, 'sync');
}
/** Local derived-state work shares admission/fencing, but cannot declare provider recovery. */
export async function runAccountMaintenance<T>(accountId: number, operation: (signal: AbortSignal) => Promise<T>, options: SyncTurnOptions = {}): Promise<T> {
  return runAccountTurn(accountId, operation, options, 'local');
}
/** Provider-backed repair must honor new throttles without claiming a successful collector run. */
export async function runAccountProviderMaintenance<T>(accountId: number, operation: (signal: AbortSignal) => Promise<T>, options: SyncTurnOptions = {}): Promise<T> {
  return runAccountTurn(accountId, operation, options, 'provider-maintenance');
}
async function runAccountTurn<T>(accountId: number, operation: (signal: AbortSignal) => Promise<T>, options: SyncTurnOptions, mode: TurnKind): Promise<T> {
  guardAccount(accountId); guardStorageCapability('sync');
  if (mode !== 'local' && isAccountDisconnected(accountId)) throw new SyncAdmissionError('SYNC_SCOPE_UNAVAILABLE');
  const budget = options.maxElapsedMs ?? TURN_MS;
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > 300_000) throw new RangeError('Invalid sync turn budget');
  options.signal?.throwIfAborted();
  const lease = await awaitSyncLease(accountId, options);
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
  const turn: LeaseContext = { lease, signal: controller.signal, deadlineAt };
  let abort: () => void = () => undefined;
  let outcome: TurnOutcome = 'failed';
  try {
    return await context.run(turn, async () => {
      assertSyncLease(accountId);
      if (mode !== 'local' && isAccountDisconnected(accountId)) throw new SyncAdmissionError('SYNC_SCOPE_UNAVAILABLE');
      startTurnHealth(lease, mode);
      const cancelled = new Promise<never>((_, reject) => {
        abort = () => reject(controller.signal.reason);
        controller.signal.addEventListener('abort', abort, { once: true });
      });
      const work = operation(controller.signal).then(value => {
        assertSyncLease(accountId);
        const caughtUp = value && typeof value === 'object' && 'caughtUp' in value ? value.caughtUp : undefined;
        outcome = mode === 'sync' && caughtUp === true ? 'complete' : mode === 'sync' && caughtUp === false ? 'partial' : 'finished';
        if (turn.failure) outcome = 'failed';
        return value;
      });
      return Promise.race([work, cancelled]);
    });
  } catch (error) {
    outcome = options.signal?.aborted || error instanceof Error && error.name === 'AbortError' ? 'cancelled' : 'failed';
    if (options.signal?.aborted) turn.failure = null;
    else {
      const failure = classifySyncFailure(error);
      if (failure === null) turn.failure = null;
      else turn.failure = combineFailure(turn.failure, failure);
    }
    throw error;
  } finally {
    clearTimeout(deadline); clearInterval(heartbeat);
    controller.signal.removeEventListener('abort', abort);
    options.signal?.removeEventListener('abort', parentAbort);
    try { finishTurnHealth(lease, mode, outcome, turn.failure); }
    finally { finishSyncLease(lease, mode === 'local' || mode === 'provider-maintenance' && turn.failure === undefined ? null : turn.failure); }
  }
}
