import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'intentmail-lease-'));
const mask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const { resumeAccountSync } = await import('./schedule.js');
const { initDatabase, getDatabase, closeDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { createAccount } = await import('../storage/services/account-storage.js');
const { EmailProvider } = await import('../types/account.js');
const { upsertFolder, commitFolderPage, getFolderCursor } = await import('../storage/services/folder-state.js');
const { acquireSyncLease, releaseSyncLease, renewSyncLease, withSyncLease, runAccountSync, assertSyncLease } = await import('./account-lease.js');
const { RetryDeferredError } = await import('../connectors/shared/retry.js');
const { acquireIdleLease, releaseIdleLease, withIdleSlot } = await import('./idle-lease.js');
const { issueAccessGrant, withAccessToken, withAccount, revokeAccessGrant } = await import('../security/access.js');
const children = new Set<ChildProcess>();
let sequence = 0;
function account() {
  const id = createAccount({ provider: EmailProvider.IMAP, email: `fixture-${++sequence}@example.invalid` }).id;
  upsertFolder({ accountId: id, folderId: 'INBOX', displayName: 'Inbox', selected: true });
  return id;
}
function worker(id: number, leaseMs = 30000, kind = 'lease') {
  const child = fork(`tests/helpers/sync-${kind === 'idle' ? 'lease' : kind}-worker.ts`, [String(id), String(leaseMs), kind], {
    execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { PATH: process.env.PATH, HOME: root, INTENTMAIL_DB_PATH: join(root, 'mail.db') },
  });
  children.add(child); return child;
}
async function receive(child: ChildProcess): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try { return (await once(child, 'message', { signal: controller.signal }))[0]; }
  finally { clearTimeout(timer); }
}
beforeAll(async () => { await initDatabase(); runMigrations(); });
afterEach(async () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
  }
  children.clear(); getDatabase().exec('DELETE FROM sync_waiters; DELETE FROM sync_schedule; DELETE FROM sync_idle_leases');
});
afterAll(() => { closeDatabase(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });

describe('durable sync admission and fencing', () => {
  it('admits one writer across real processes and fences unowned cursor writes', async () => {
    const id = account(); const first = worker(id);
    expect(await receive(first)).toMatchObject({ kind: 'acquired' });
    const second = worker(id);
    expect(await receive(second)).toEqual({ kind: 'rejected', code: 'SYNC_IN_PROGRESS' });
    expect(() => commitFolderPage(id, 'INBOX', 0, { kind: 'imap', uidValidity: '1', lastUid: 10 }, () => undefined))
      .toThrow('cannot start');
    const committed = receive(first); first.send('commit'); expect(await committed).toEqual({ kind: 'committed' });
    expect(getFolderCursor(id, 'INBOX')).toMatchObject({ revision: 1, cursor: { lastUid: 1 } });
  }, 15000);

  it('recovers after an actual process kill and lease expiry without advancing a partial page', async () => {
    const id = account(); const child = worker(id, 2000);
    const receipt = await receive(child) as { lease: { epoch: number }; row: { expires_at: number } };
    const partial = receive(child); child.send('partial'); expect(await partial).toEqual({ kind: 'partial' });
    const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
    expect(getFolderCursor(id, 'INBOX')).toBeNull();
    expect(getDatabase().prepare('SELECT display_name FROM mail_folders WHERE account_id=?').get(id)).toEqual({ display_name: 'Inbox' });
    expect(() => acquireSyncLease(id)).toThrow('cannot start');
    await new Promise(resolve => setTimeout(resolve, Math.max(0, receipt.row.expires_at - Date.now() + 20)));
    const replacement = acquireSyncLease(id);
    expect(replacement.epoch).toBe(receipt.lease.epoch + 1);
    withSyncLease(replacement, new AbortController().signal, () => commitFolderPage(id, 'INBOX', 0,
      { kind: 'imap', uidValidity: '1', lastUid: 2 }, () => undefined));
    expect(getFolderCursor(id, 'INBOX')).toMatchObject({ revision: 1, cursor: { lastUid: 2 } });
    releaseSyncLease(replacement);
  }, 15000);

  it('rejects late cursor writes and cleanup from an expired worker after takeover', async () => {
    const id = account(); const child = worker(id, 500);
    const receipt = await receive(child) as { row: { expires_at: number } };
    await new Promise(resolve => setTimeout(resolve, Math.max(0, receipt.row.expires_at - Date.now() + 20)));
    const replacement = acquireSyncLease(id);
    const rejected = receive(child); child.send('commit');
    expect(await rejected).toEqual({ kind: 'rejected', code: 'SYNC_LEASE_LOST' });
    expect(getFolderCursor(id, 'INBOX')).toBeNull();
    expect(renewSyncLease(replacement)).toBe(true);
    releaseSyncLease(replacement);
  }, 15000);

  it('enforces the shared active-worker ceiling and frees capacity after release', async () => {
    const ids = [account(), account(), account(), account()];
    const leases = ids.slice(0, 3).map(id => acquireSyncLease(id));
    const peer = worker(ids[3]); expect(await receive(peer)).toEqual({ kind: 'rejected', code: 'SYNC_CAPACITY' });
    releaseSyncLease(leases[0]);
    const next = acquireSyncLease(ids[3]); releaseSyncLease(next);
    leases.slice(1).forEach(lease => releaseSyncLease(lease));
  }, 15000);

  it('persists long throttles across connection restarts while healthy accounts progress', async () => {
    const throttled = account(); const healthy = account(); const retryAt = Date.now() + 3600000;
    await expect(runAccountSync(throttled, async () => { throw new RetryDeferredError(429, retryAt); })).rejects.toMatchObject({ retryAt });
    closeDatabase(); await initDatabase();
    let called = false;
    await expect(runAccountSync(throttled, async () => { called = true; })).rejects.toMatchObject({ code: 'SYNC_DEFERRED', retryAt });
    expect(called).toBe(false);
    expect(await runAccountSync(healthy, async () => 'healthy')).toBe('healthy');
  });

  it('releases a hung worker on deadline and blocks its late continuation', async () => {
    const id = account(); let resume!: () => void; let late!: Promise<unknown>;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    await expect(runAccountSync(id, async () => {
      late = gate.then(() => { assertSyncLease(id); });
      return late;
    }, { maxElapsedMs: 30 })).rejects.toMatchObject({ name: 'TimeoutError' });
    await expect(runAccountSync(id, async () => 'replacement')).rejects.toMatchObject({ code: 'SYNC_DEFERRED' });
    resumeAccountSync(id);
    expect(await runAccountSync(id, async () => 'replacement')).toBe('replacement');
    resume(); await expect(late).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('cancels before admission and during execution, and cannot renew an expired lease', async () => {
    const id = account(); const stopped = AbortSignal.abort();
    await expect(runAccountSync(id, async () => undefined, { signal: stopped })).rejects.toMatchObject({ name: 'AbortError' });
    expect(getDatabase().prepare('SELECT 1 FROM sync_schedule WHERE account_id=?').get(id)).toBeUndefined();
    const controller = new AbortController();
    await expect(runAccountSync(id, async signal => { controller.abort(); signal.throwIfAborted(); }, { signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    const lease = acquireSyncLease(id); getDatabase().prepare('UPDATE sync_schedule SET expires_at=0 WHERE account_id=?').run(id);
    expect(renewSyncLease(lease)).toBe(false); releaseSyncLease(lease);
  });
  it('rolls back a page if lease ownership expires during its synchronous writes', () => {
    const id = account(); const lease = acquireSyncLease(id);
    expect(() => withSyncLease(lease, new AbortController().signal, () => commitFolderPage(id, 'INBOX', 0,
      { kind: 'imap', uidValidity: '1', lastUid: 10 }, () => {
        getDatabase().prepare("UPDATE mail_folders SET display_name='uncommitted' WHERE account_id=?").run(id);
        getDatabase().prepare('UPDATE sync_schedule SET expires_at=0 WHERE account_id=?').run(id);
      }))).toThrow('no longer owns');
    expect(getFolderCursor(id, 'INBOX')).toBeNull();
    expect(getDatabase().prepare('SELECT display_name FROM mail_folders WHERE account_id=?').get(id)).toEqual({ display_name: 'Inbox' });
    releaseSyncLease(lease);
  });
  it('checks elapsed time even when synchronous work delays the deadline timer', async () => {
    const id = account();
    await expect(runAccountSync(id, async () => {
      const end = Date.now() + 20;
      while (Date.now() < end) { /* Synthetic synchronous parser. */ }
      return 'late';
    }, { maxElapsedMs: 1 })).rejects.toMatchObject({ name: 'TimeoutError' });
    await expect(runAccountSync(id, async () => 'recovered')).rejects.toMatchObject({ code: 'SYNC_DEFERRED' });
    resumeAccountSync(id);
    expect(await runAccountSync(id, async () => 'recovered')).toBe('recovered');
  });
  it('preserves FIFO admission across processes and prevents a hot account cutting ahead', async () => {
    const ids = Array.from({ length: 5 }, () => account());
    const held = ids.slice(0, 3).map(id => acquireSyncLease(id));
    const queued = (id: number) => getDatabase().prepare('SELECT 1 FROM sync_waiters WHERE account_id=?').get(id);
    const a = worker(ids[3], 30000, 'queue'); expect(await receive(a)).toEqual({ kind: 'ready' }); a.send('go');
    await vi.waitFor(() => expect(queued(ids[3])).toBeDefined());
    const b = worker(ids[4], 30000, 'queue'); expect(await receive(b)).toEqual({ kind: 'ready' }); b.send('go');
    await vi.waitFor(() => expect(queued(ids[4])).toBeDefined());
    const startedA = receive(a); releaseSyncLease(held[0]);
    expect(() => acquireSyncLease(ids[0])).toThrow('cannot start');
    expect(await startedA).toEqual({ kind: 'started' });
    let hotRan = false;
    const hot = runAccountSync(ids[0], async () => { hotRan = true; });
    const startedB = receive(b); const completedA = receive(a); a.send('finish');
    expect(await completedA).toEqual({ kind: 'completed' });
    expect(await startedB).toEqual({ kind: 'started' }); expect(hotRan).toBe(false);
    const completedB = receive(b); b.send('finish'); expect(await completedB).toEqual({ kind: 'completed' });
    await hot; expect(hotRan).toBe(true);
    held.slice(1).forEach(lease => releaseSyncLease(lease));
  }, 20000);

  it('removes cancelled or timed-out queue entries without consuming a worker', async () => {
    const held = [account(), account(), account()].map(id => acquireSyncLease(id));
    const id = account(); const controller = new AbortController(); let ran = false;
    const pending = runAccountSync(id, async () => { ran = true; }, { signal: controller.signal });
    expect(getDatabase().prepare('SELECT 1 FROM sync_waiters WHERE account_id=?').get(id)).toBeDefined();
    controller.abort(); await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(getDatabase().prepare('SELECT 1 FROM sync_waiters WHERE account_id=?').get(id)).toBeUndefined();
    await expect(runAccountSync(id, async () => { ran = true; }, { maxQueueWaitMs: 20 }))
      .rejects.toMatchObject({ code: 'SYNC_QUEUE_TIMEOUT' });
    expect(ran).toBe(false); expect(getDatabase().prepare('SELECT 1 FROM sync_waiters WHERE account_id=?').get(id)).toBeUndefined();
    held.forEach(lease => releaseSyncLease(lease));
  });

  it('expires a killed process queue entry so it cannot reserve capacity forever', async () => {
    const held = [account(), account(), account()].map(id => acquireSyncLease(id));
    const id = account(); const child = worker(id, 30000, 'queue');
    expect(await receive(child)).toEqual({ kind: 'ready' }); child.send('go');
    await vi.waitFor(() => expect(getDatabase().prepare('SELECT 1 FROM sync_waiters WHERE account_id=?').get(id)).toBeDefined());
    const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
    const row = getDatabase().prepare('SELECT expires_at FROM sync_waiters WHERE account_id=?').get(id) as { expires_at: number };
    releaseSyncLease(held[0]); const healthy = account();
    const ran = runAccountSync(healthy, async () => Date.now());
    expect(await ran).toBeGreaterThanOrEqual(row.expires_at);
    expect(getDatabase().prepare('SELECT 1 FROM sync_waiters WHERE account_id=?').get(id)).toBeUndefined();
    held.slice(1).forEach(lease => releaseSyncLease(lease));
  }, 20000);
  it('shares the IDLE ceiling across processes and protects a successor from stale cleanup', async () => {
    const ids = Array.from({ length: 4 }, () => account());
    const held = ids.slice(0, 3).map(id => acquireIdleLease(id)!);
    const denied = worker(ids[3], 30000, 'idle'); expect(await receive(denied)).toEqual({ kind: 'rejected', code: 'SYNC_IDLE_CAPACITY' });
    let connected = false;
    expect(await withIdleSlot(ids[3], new AbortController().signal, async () => { connected = true; })).toBe(false);
    expect(connected).toBe(false);
    releaseIdleLease(held[0]); const peer = worker(ids[3], 30000, 'idle');
    expect(await receive(peer)).toMatchObject({ kind: 'acquired' }); expect(acquireIdleLease(ids[3])).toBeNull();
    const completed = receive(peer); peer.send('commit'); expect(await completed).toEqual({ kind: 'completed' });
    getDatabase().prepare('UPDATE sync_idle_leases SET expires_at=0 WHERE account_id=?').run(ids[1]);
    const replacement = acquireIdleLease(ids[1])!; releaseIdleLease(held[1]);
    expect(getDatabase().prepare('SELECT owner FROM sync_idle_leases WHERE account_id=?').get(ids[1])).toEqual({ owner: replacement.owner });
    releaseIdleLease(replacement); releaseIdleLease(held[2]);
  }, 15000);
  it('revalidates account authorization while queued and removes a revoked caller', async () => {
    const held = [account(), account(), account()].map(id => acquireSyncLease(id));
    const id = account(); const grant = issueAccessGrant({ label: 'synthetic waiter', accountIds: [id], capabilities: ['read', 'sync'] });
    let ran = false;
    const waiting = withAccessToken(grant.token, () => withAccount(id, () => runAccountSync(id, async () => { ran = true; })));
    expect(getDatabase().prepare('SELECT 1 FROM sync_waiters WHERE account_id=?').get(id)).toBeDefined();
    revokeAccessGrant(grant.grant.id); await expect(waiting).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(ran).toBe(false); expect(getDatabase().prepare('SELECT 1 FROM sync_waiters WHERE account_id=?').get(id)).toBeUndefined();
    held.forEach(lease => releaseSyncLease(lease));
  });
  it('aborts an IDLE session when its ownership expires and preserves the replacement slot', async () => {
    const id = account(); vi.useFakeTimers();
    try {
      let cancelled = false;
      const running = withIdleSlot(id, new AbortController().signal, signal => new Promise<void>(resolve => {
        signal.addEventListener('abort', () => { cancelled = true; resolve(); }, { once: true });
      }));
      getDatabase().prepare('UPDATE sync_idle_leases SET expires_at=0 WHERE account_id=?').run(id);
      const replacement = acquireIdleLease(id)!;
      await vi.advanceTimersByTimeAsync(10000); await running;
      expect(cancelled).toBe(true);
      expect(getDatabase().prepare('SELECT owner FROM sync_idle_leases WHERE account_id=?').get(id)).toEqual({ owner: replacement.owner });
      releaseIdleLease(replacement);
    } finally { vi.useRealTimers(); }
  });
});
