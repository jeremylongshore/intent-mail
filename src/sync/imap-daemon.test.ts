import { beforeAll, afterAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AccountBackend, EmailProvider } from '../types/account.js';

const mocks = vi.hoisted(() => ({ client: vi.fn(), gmailDelta: vi.fn(), graphDelta: vi.fn(),
  expiring: vi.fn(), push: vi.fn(), watch: vi.fn(), received: vi.fn(), processed: vi.fn(), collector: vi.fn() }));
vi.mock('../connectors/provider-client.js', () => ({ getProviderClientForAccount: mocks.client }));
vi.mock('../connectors/gmail/index.js', () => ({ createGmailSync: (factory: () => Promise<unknown>) => ({ run: async (...args: unknown[]) => { await factory(); return mocks.gmailDelta(...args); } }) }));
vi.mock('../connectors/outlook/sync.js', () => ({ createOutlookSync: (factory: () => Promise<unknown>) => ({ run: async (...args: unknown[]) => { await factory(); return mocks.graphDelta(...args); } }) }));
vi.mock('./watch-manager.js', () => ({ getAccountsWithExpiringWatches: mocks.expiring, getAccountsWithPushEnabled: mocks.push,
  startWatch: mocks.watch, logPushNotification: mocks.received, markPushNotificationProcessed: mocks.processed }));
vi.mock('./imap-collector.js', () => ({ startImapCollector: mocks.collector }));

const directory = mkdtempSync(join(tmpdir(), 'imap-daemon-'));
const mask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(directory, 'mail.db'); process.env.INTENTMAIL_MASTER_KEY = 'a'.repeat(64);
const { initDatabase, closeDatabase, getDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { createAccount, updateSyncState } = await import('../storage/services/account-storage.js');
const { disconnectArchiveAccount, resumeArchiveCollection } = await import('../storage/services/archive-retention.js');
const { saveImapProfile } = await import('../storage/services/imap-profile.js');
const daemon = await import('./sync-daemon.js');
let gmail: number; let graph: number; let imap: number; let disguised: number;
beforeAll(async () => {
  await initDatabase(); runMigrations();
  const tokens = { accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', expiresAt: '2099-01-01T00:00:00Z' };
  gmail = createAccount({ provider: EmailProvider.GMAIL, email: 'api@example.test', tokens }).id;
  graph = createAccount({ provider: EmailProvider.OUTLOOK, email: 'graph@example.test', tokens }).id;
  imap = createAccount({ provider: EmailProvider.IMAP, email: 'imap@example.test' }).id;
  disguised = createAccount({ provider: EmailProvider.GMAIL, backend: AccountBackend.IMAP, email: 'imap-gmail@example.test' }).id;
  saveImapProfile(imap, { host: 'imap.example.test', port: 993, tls: 'implicit', user: 'imap@example.test', password: { kind: 'env', name: 'TEST_PASSWORD' } });
  // Stale legacy fields must not route an IMAP backend through an OAuth poller.
  getDatabase().prepare("UPDATE accounts SET access_token='legacy',refresh_token='legacy',last_history_id='old' WHERE id=?").run(disguised);
});
beforeEach(() => {
  vi.clearAllMocks();
  mocks.collector.mockImplementation(() => {
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    return { done, stop: vi.fn(async () => { finish(); }) };
  });
  mocks.push.mockReturnValue([]); mocks.expiring.mockReturnValue([]); mocks.received.mockReturnValue(7);
  mocks.client.mockImplementation(async (id: number) => id === gmail ? { gmail: {} } : { outlook: {} });
  mocks.gmailDelta.mockResolvedValue({ messagesAdded: 2, labelsChanged: 1, newHistoryId: '20', syncedAt: '2026-12-08T00:00:00Z' });
  mocks.graphDelta.mockResolvedValue({ messagesAdded: 3, labelsChanged: 0, deltaLink: 'https://graph.example.test/delta', syncedAt: '2026-12-08T00:00:00Z' });
  updateSyncState({ accountId: gmail, syncState: { lastHistoryId: '10' } });
  updateSyncState({ accountId: graph, syncState: { deltaToken: 'https://graph.example.test/old' } });
});
afterEach(async () => { await daemon.stopDaemon(); vi.useRealTimers(); });
afterAll(() => { closeDatabase(); process.umask(mask); rmSync(directory, { recursive: true, force: true }); });

describe('IMAP integration with the shared daemon', () => {
  it('skips disconnected OAuth polling, watch renewal and push delivery even after credentials are replenished', async () => {
    const ids: number[] = [];
    const tokens = { accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', expiresAt: '2099-01-01' };
    try {
      for (const provider of [EmailProvider.GMAIL, EmailProvider.OUTLOOK]) {
        const id = createAccount({ provider, email: `disconnected-${provider}@example.test`, tokens }).id;
        ids.push(id); disconnectArchiveAccount(id);
        // An explicit reauthorization can refresh credentials before the separate
        // resume action. That must not silently opt the account back into polling.
        getDatabase().prepare('UPDATE accounts SET access_token=?,refresh_token=?,push_enabled=1 WHERE id=?')
          .run('renewed-synthetic-access', 'renewed-synthetic-refresh', id);
      }
      mocks.expiring.mockReturnValue(ids.map(id => ({ id, email: 'synthetic@example.test' })));
      await daemon.pollNonPushAccounts(); await daemon.pollOutlookAccounts();
      expect(mocks.client.mock.calls.every(([id]) => !ids.includes(id))).toBe(true);
      expect(await daemon.renewExpiringWatches('synthetic-topic')).toMatchObject({ renewed: 0, failed: 0 });
      expect(mocks.watch).not.toHaveBeenCalled();
      expect(await daemon.processPushNotification('disconnected-gmail@example.test', 'synthetic-history')).toMatchObject({ success: false, emailsSynced: 0 });
      expect(mocks.received).not.toHaveBeenCalled();
    } finally {
      for (const id of ids) getDatabase().prepare('UPDATE accounts SET is_active=0 WHERE id=?').run(id);
    }
  });
  it('stops disconnected collectors and only restarts them after explicit resumption', async () => {
    vi.useFakeTimers(); daemon.startDaemon({ autoRenewWatches: false, pollingInterval: 1000 });
    const original = mocks.collector.mock.results[0].value;
    try {
      disconnectArchiveAccount(imap);
      await vi.advanceTimersByTimeAsync(2000);
      expect(original.stop).toHaveBeenCalledOnce(); expect(mocks.collector).toHaveBeenCalledOnce();
      resumeArchiveCollection(imap); await vi.advanceTimersByTimeAsync(1000);
      expect(mocks.collector).toHaveBeenCalledTimes(2); expect(mocks.collector.mock.calls[1][0]).toBe(imap);
    } finally { await daemon.stopDaemon(); resumeArchiveCollection(imap); }
  });
  it('starts each registered profile once and awaits stop before reporting shutdown', async () => {
    vi.useFakeTimers();
    let finish: () => void = () => undefined;
    const done = new Promise<void>(resolve => { finish = resolve; });
    const stop = vi.fn(async () => { finish(); });
    mocks.collector.mockReturnValue({ done, stop });
    daemon.startDaemon({ autoRenewWatches: false, pollingInterval: 1000 });
    daemon.startDaemon({ autoRenewWatches: false });
    expect(mocks.collector).toHaveBeenCalledTimes(1);
    expect(mocks.collector.mock.calls[0][0]).toBe(imap); expect(daemon.isDaemonRunning()).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.client.mock.calls.map(c => c[0])).not.toContain(imap);
    expect(mocks.client.mock.calls.map(c => c[0])).not.toContain(disguised);
    await daemon.stopDaemon(); expect(stop).toHaveBeenCalledOnce(); expect(daemon.isDaemonRunning()).toBe(false);
    const count = mocks.client.mock.calls.length; await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.client.mock.calls).toHaveLength(count);
  });
  it('keeps OAuth polling restricted to its backend and records progress independently', async () => {
    expect(await daemon.pollNonPushAccounts()).toMatchObject({ polled: 1, emailsSynced: 3, errors: [] });
    expect(await daemon.pollOutlookAccounts()).toMatchObject({ polled: 1, emailsSynced: 3, errors: [] });
    expect(mocks.client.mock.calls.map(c => c[0])).toEqual([gmail, graph]);
    // The sync adapter owns its atomic checkpoint; the daemon must not overwrite it.
    expect(getDatabase().prepare('SELECT last_history_id FROM accounts WHERE id=?').get(gmail)).toEqual({ last_history_id: '10' });
    mocks.gmailDelta.mockRejectedValueOnce(new Error('synthetic transient'));
    expect(await daemon.pollNonPushAccounts()).toMatchObject({ polled: 0, errors: [expect.stringContaining('Operation failed')] });
    mocks.graphDelta.mockRejectedValueOnce(new Error('synthetic graph failure'));
    expect(await daemon.pollOutlookAccounts()).toMatchObject({ polled: 0, errors: [expect.stringContaining('Operation failed')] });
  });
  it('preserves push notification success/failure receipts while adding IMAP workers', async () => {
    expect(await daemon.processPushNotification('missing@example.test', '12')).toMatchObject({ success: false });
    expect(await daemon.processPushNotification('api@example.test', '12')).toMatchObject({ success: true, emailsSynced: 3 });
    expect(mocks.gmailDelta).toHaveBeenCalledWith(); expect(mocks.processed).toHaveBeenCalledWith(7, true);
    mocks.gmailDelta.mockRejectedValueOnce(new Error('synthetic failure'));
    expect(await daemon.processPushNotification('api@example.test', '21')).toMatchObject({ success: false, error: 'Operation failed' });
    expect(mocks.processed).toHaveBeenCalledWith(7, false, 'Operation failed');
  });
  it('renews only supported watch clients and isolates a failed renewal', async () => {
    mocks.expiring.mockReturnValue([{ id: gmail, email: 'api@example.test' }, { id: graph, email: 'graph@example.test' }]);
    expect(await daemon.renewExpiringWatches('synthetic-topic')).toMatchObject({ renewed: 1, failed: 1 });
    mocks.watch.mockRejectedValueOnce(new Error('synthetic watch failure'));
    expect(await daemon.renewExpiringWatches('synthetic-topic')).toMatchObject({ renewed: 0, failed: 2 });
  });
  it('starts Graph alongside a slow Gmail cycle and cancels polling during shutdown', async () => {
    vi.useFakeTimers(); let runningSignal: AbortSignal | undefined;
    mocks.gmailDelta.mockImplementationOnce(({ signal }: { signal: AbortSignal }) => new Promise((_, reject) => {
      runningSignal = signal; signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    daemon.startDaemon({ autoRenewWatches: false, pollingInterval: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.gmailDelta).toHaveBeenCalledOnce(); expect(mocks.graphDelta).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2000); expect(mocks.gmailDelta).toHaveBeenCalledOnce();
    await daemon.stopDaemon(); expect(runningSignal?.aborted).toBe(true); expect(daemon.isDaemonRunning()).toBe(false);
    const count = mocks.client.mock.calls.length; await vi.advanceTimersByTimeAsync(3000); expect(mocks.client).toHaveBeenCalledTimes(count);
  });
  it('discovers new IMAP profiles and stops deactivated profiles without restarting the daemon', async () => {
    vi.useFakeTimers(); daemon.startDaemon({ autoRenewWatches: false, pollingInterval: 1000 });
    const original = mocks.collector.mock.results[0].value;
    try {
      saveImapProfile(disguised, { host: 'imap.example.test', port: 993, tls: 'implicit', user: 'imap-gmail@example.test', password: { kind: 'env', name: 'TEST_PASSWORD' } });
      await vi.advanceTimersByTimeAsync(1000);
      expect(mocks.collector.mock.calls.map(c => c[0])).toEqual([imap, disguised]);
      getDatabase().prepare('UPDATE accounts SET is_active=0 WHERE id=?').run(imap);
      await vi.advanceTimersByTimeAsync(1000); expect(original.stop).toHaveBeenCalledOnce();
    } finally {
      await daemon.stopDaemon();
      getDatabase().prepare('UPDATE accounts SET is_active=1 WHERE id=?').run(imap);
      getDatabase().prepare('DELETE FROM imap_profiles WHERE account_id=?').run(disguised);
    }
  });
  it('awaits renewal and collector cleanup, prevents overlapping renewals and rejects restarts during shutdown', async () => {
    vi.useFakeTimers(); let renewed!: () => void; let stopped!: () => void;
    mocks.expiring.mockReturnValue([{ id: gmail, email: 'api@example.test' }]);
    mocks.watch.mockImplementationOnce(() => new Promise<void>(resolve => { renewed = resolve; }));
    const cleanup = new Promise<void>(resolve => { stopped = resolve; });
    const stop = vi.fn(() => cleanup); mocks.collector.mockReturnValueOnce({ done: cleanup, stop });
    daemon.startDaemon({ pubsubTopic: 'synthetic', autoRenewWatches: true, renewalCheckInterval: 100, pollingInterval: 1000 });
    await vi.advanceTimersByTimeAsync(500); expect(mocks.watch).toHaveBeenCalledOnce();
    const shuttingDown = daemon.stopDaemon(); const concurrentStop = daemon.stopDaemon();
    daemon.startDaemon({ autoRenewWatches: false }); expect(mocks.collector).toHaveBeenCalledOnce();
    expect(daemon.isDaemonRunning()).toBe(true); stopped(); renewed();
    await Promise.all([shuttingDown, concurrentStop]); expect(stop).toHaveBeenCalledOnce(); expect(daemon.isDaemonRunning()).toBe(false);
  });
  it('handles collector rejection without an unhandled rejection and validates timer intervals', async () => {
    vi.useFakeTimers();
    expect(() => daemon.startDaemon({ pollingInterval: 0 })).toThrow('interval'); expect(daemon.isDaemonRunning()).toBe(false);
    mocks.collector.mockReturnValueOnce({ done: Promise.reject(new Error('synthetic failure')), stop: async () => undefined });
    daemon.startDaemon({ autoRenewWatches: false, pollingInterval: 1000 });
    await vi.advanceTimersByTimeAsync(1000); expect(mocks.collector).toHaveBeenCalledTimes(2);
  });
});
