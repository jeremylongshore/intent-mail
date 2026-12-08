import { randomUUID } from 'node:crypto';
import { getDatabase } from '../storage/database.js';
import { isAccountDisconnected } from '../storage/retention-state.js';
import { guardAccount, guardStorageCapability } from '../security/storage-scope.js';

/** IDLE is an optional wakeup hint; accounts without a slot continue polling. */
export const MAX_IDLE_CONNECTIONS = 3;
export interface IdleLease { accountId: number; owner: string }
export function acquireIdleLease(accountId: number): IdleLease | null {
  guardAccount(accountId); guardStorageCapability('sync');
  const db = getDatabase();
  return db.transaction(() => {
    if (isAccountDisconnected(accountId)) return null;
    const now = Date.now();
    db.prepare('DELETE FROM sync_idle_leases WHERE expires_at<=?').run(now);
    const active = db.prepare('SELECT is_active,backend FROM accounts WHERE id=?').get(accountId) as { is_active: number; backend: string } | undefined;
    if (!active?.is_active || active.backend !== 'imap' || db.prepare('SELECT 1 FROM sync_idle_leases WHERE account_id=?').get(accountId)) return null;
    const count = db.prepare('SELECT COUNT(*) n FROM sync_idle_leases').get() as { n: number };
    if (count.n >= MAX_IDLE_CONNECTIONS) return null;
    const lease = { accountId, owner: randomUUID() };
    db.prepare('INSERT INTO sync_idle_leases(account_id,owner,expires_at) VALUES(?,?,?)').run(accountId, lease.owner, now + 30000);
    return lease;
  }).immediate();
}
export function releaseIdleLease(lease: IdleLease): void {
  getDatabase().prepare('DELETE FROM sync_idle_leases WHERE account_id=? AND owner=?').run(lease.accountId, lease.owner);
}
export async function withIdleSlot(accountId: number, signal: AbortSignal, work: (signal: AbortSignal) => Promise<void>): Promise<boolean> {
  signal.throwIfAborted();
  const lease = acquireIdleLease(accountId); if (!lease) return false;
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  const heartbeat = setInterval(() => {
    try {
      guardAccount(accountId); guardStorageCapability('sync');
      if (isAccountDisconnected(accountId)) { controller.abort(); return; }
      const now = Date.now();
      if (!getDatabase().prepare(`UPDATE sync_idle_leases SET expires_at=? WHERE account_id=? AND owner=? AND expires_at>?
        AND EXISTS(SELECT 1 FROM accounts WHERE id=? AND is_active=1)`)
        .run(now + 30000, accountId, lease.owner, now, accountId).changes) controller.abort();
    } catch { controller.abort(); }
  }, 10000);
  try { await work(controller.signal); return true; }
  finally { clearInterval(heartbeat); signal.removeEventListener('abort', abort); releaseIdleLease(lease); }
}
