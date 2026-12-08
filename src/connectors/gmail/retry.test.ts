import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'intentmail-gmail-retry-'));
const mask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db'); process.env.INTENTMAIL_MASTER_KEY = 'd'.repeat(64);
const { initDatabase, closeDatabase, getDatabase } = await import('../../storage/database.js');
const { runMigrations } = await import('../../storage/migrations.js');
const { createAccount } = await import('../../storage/services/account-storage.js');
const { EmailProvider } = await import('../../types/account.js');
const { approveFixtureAccount } = await import('../../../tests/helpers/account-permissions.js');
const { issueAccessGrant, withAccessToken, withAccount } = await import('../../security/access.js');
const { GmailOAuth } = await import('./oauth.js');
const { GmailClient } = await import('./client.js');
const { GmailSync } = await import('./sync.js');
const { boundedGmailRequest } = await import('./retry.js');
const { listSyncFailures } = await import('../../sync/quarantine.js');
let sequence = 0;
const credentials = { accessToken: 'synthetic', refreshToken: 'synthetic-refresh', expiresAt: '2099-01-01T00:00:00Z' };
type Transport = ReturnType<InstanceType<typeof GmailOAuth>['getClient']>['transporter'];
type Options = Parameters<Transport['request']>[0];
async function response(config: Options, status = 200, headers = new Headers(), data: unknown = {}) {
  const result = new Response(JSON.stringify(data), { status, headers });
  await result.text(); // Gaxios v7 retains parsed error data only after body consumption.
  return Object.assign(result, { config, data }) as never;
}
function fixture() {
  const account = createAccount({ provider: EmailProvider.GMAIL, email: `retry-${++sequence}@example.invalid`, tokens: credentials });
  approveFixtureAccount(account.id);
  const grant = issueAccessGrant({ label: 'synthetic retry', accountIds: [account.id], capabilities: ['read', 'sync', 'send', 'write'] });
  const oauth = new GmailOAuth({ clientId: 'synthetic', clientSecret: 'synthetic', redirectUri: 'http://localhost/cb' }); oauth.setCredentials(credentials);
  const client = new GmailClient(oauth); const transport = oauth.getClient().transporter;
  const scope = <T>(operation: () => Promise<T>) => withAccessToken(grant.token, () => withAccount(account.id, operation));
  const request = (options: Options = {}) => scope(() => transport.request({ url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/synthetic', method: 'GET', ...options }));
  return { account, client, transport, scope, request };
}
beforeAll(async () => { await initDatabase(); runMigrations(); vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Unexpected live network'); })); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
afterAll(() => { closeDatabase(); vi.unstubAllGlobals(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });

describe('bounded Gmail retries through the real Gaxios transport', () => {
  it('honors Retry-After before replaying a GET and disables nested SDK retries', async () => {
    vi.useFakeTimers(); const f = fixture(); const times: number[] = [];
    const fetchImplementation = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const config = init as Options;
      times.push(Date.now()); expect(config?.retry).toBe(false); expect(config?.retryConfig?.retry).toBe(0);
      return new Response(JSON.stringify({ complete: true }), { status: times.length === 1 ? 429 : 200,
        headers: { 'Retry-After': '2', 'Content-Type': 'application/json' } });
    });
    const done = expect(f.request({ fetchImplementation })).resolves.toMatchObject({ data: { complete: true } });
    await vi.advanceTimersByTimeAsync(0); expect(fetchImplementation).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1999); expect(fetchImplementation).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); await done; expect(times[1] - times[0]).toBe(2000);
  });

  it('persists a long throttle deadline across database restart while another account progresses', async () => {
    vi.useFakeTimers(); const f = fixture(); const healthy = fixture(); const started = Date.now();
    const adapter = vi.fn(async (config: Options) => {
      const path = new URL(String(config?.url)).pathname;
      if (path.endsWith('/profile')) return response(config, 429, new Headers({ 'Retry-After': '120' }));
      throw new Error('Throttled sync must not dispatch a message request');
    });
    // Keep the real SDK and Gaxios request path, replacing only the network adapter.
    const original = f.transport.request.bind(f.transport);
    f.transport.request = <T>(options: Options = {}) => original<T>({ ...options, adapter });
    await expect(f.scope(() => new GmailSync(f.client, f.account.id).run())).rejects.toMatchObject({ code: 'HTTP_RETRY_DEFERRED', retryAt: started + 120000 });
    expect(adapter).toHaveBeenCalledTimes(1); expect(listSyncFailures(f.account.id).items).toEqual([]);
    expect(getDatabase().prepare('SELECT next_attempt_at,owner FROM sync_schedule WHERE account_id=?').get(f.account.id)).toEqual({ next_attempt_at: started + 120000, owner: null });
    closeDatabase(); await initDatabase();
    const good = vi.fn(async (config: Options) => {
      const path = new URL(String(config?.url)).pathname;
      const data = path.endsWith('/profile') ? { emailAddress: healthy.account.email, historyId: '100', messagesTotal: 0 }
        : path.endsWith('/labels') ? { labels: [] } : path.endsWith('/messages') ? { messages: [] } : { historyId: '100', history: [] };
      return response(config, 200, new Headers(), data);
    });
    const healthyRequest = healthy.transport.request.bind(healthy.transport);
    healthy.transport.request = <T>(options: Options = {}) => healthyRequest<T>({ ...options, adapter: good });
    expect(await healthy.scope(() => new GmailSync(healthy.client, healthy.account.id).run())).toMatchObject({ caughtUp: true });
    await expect(f.scope(() => new GmailSync(f.client, f.account.id).run())).rejects.toMatchObject({ code: 'SYNC_DEFERRED', retryAt: started + 120000 });
    expect(adapter).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120001);
    await expect(f.scope(() => new GmailSync(f.client, f.account.id).run())).rejects.toMatchObject({ code: 'HTTP_RETRY_DEFERRED', retryAt: started + 240001 });
    expect(adapter).toHaveBeenCalledTimes(2);
  });

  it('keeps the final response deadline and HTTP-date form even when no retries remain', async () => {
    vi.useFakeTimers(); const f = fixture(); vi.setSystemTime(new Date('2026-12-08T12:00:00Z'));
    const due = Date.now() + 90000;
    const adapter = vi.fn(async (config: Options) => response(config, 503, new Headers({ 'Retry-After': new Date(due).toUTCString() })));
    await expect(f.request({ adapter, retryConfig: { retry: 0 } })).rejects.toMatchObject({ code: 'HTTP_RETRY_DEFERRED', status: 503, retryAt: due });
    expect(adapter).toHaveBeenCalledTimes(1);
  });

  it('bounds 5xx and socket-loss attempts and uses exponential jitter', async () => {
    vi.useFakeTimers(); vi.spyOn(Math, 'random').mockReturnValue(0.5); const f = fixture();
    for (const network of [false, true]) {
      const times: number[] = [];
      const adapter = vi.fn(async (config: Options) => {
        times.push(Date.now());
        if (network) throw Object.assign(new Error('synthetic socket loss'), { code: 'ECONNRESET' });
        return response(config, 503);
      });
      const done = expect(f.request({ adapter, retryConfig: { retry: 100 } })).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(10000); await done;
      expect(adapter).toHaveBeenCalledTimes(5); expect(times.slice(1).map((time, i) => time - times[i])).toEqual([1000, 1500, 2500, 4500]);
    }
  });

  it('does not replay writes or permanent HTTP failures even if SDK options request retries', async () => {
    const f = fixture();
    for (const [method, status, path] of [['POST', 503, 'send'], ['DELETE', 503, 'synthetic'], ['GET', 403, 'synthetic']] as const) {
      const adapter = vi.fn(async (config: Options) => response(config, status, new Headers({ 'Retry-After': '120' })));
      await expect(f.request({ url: `https://gmail.googleapis.com/gmail/v1/users/me/messages/${path}`, method, adapter,
        retryConfig: { retry: 4, httpMethodsToRetry: ['POST', 'DELETE', 'GET'] } })).rejects.toThrow();
      expect(adapter).toHaveBeenCalledTimes(1);
    }
  });

  it('retries only the documented rate-limit variants of HTTP 403', async () => {
    vi.useFakeTimers(); const f = fixture();
    for (const reason of ['rateLimitExceeded', 'userRateLimitExceeded', 'dailyLimitExceeded', 'domainPolicy', 'unknown']) {
      const adapter = vi.fn(async (config: Options) => response(config, 403, new Headers(), { error: { errors: [{ reason }] } }));
      const done = expect(f.request({ adapter, retryConfig: { retry: 1 } })).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(1000); await done;
      expect(adapter).toHaveBeenCalledTimes(['rateLimitExceeded', 'userRateLimitExceeded'].includes(reason) ? 2 : 1);
    }
  });

  it('cancels backoff and a non-cooperating request without a later dispatch', async () => {
    vi.useFakeTimers(); const f = fixture(); const abort = new AbortController();
    const adapter = vi.fn(async (config: Options) => response(config, 429, new Headers({ 'Retry-After': '20' })));
    const done = expect(f.request({ adapter, signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(0); expect(adapter).toHaveBeenCalledTimes(1); abort.abort(); await done;
    await vi.advanceTimersByTimeAsync(30000); expect(adapter).toHaveBeenCalledTimes(1);
    let release: () => void = () => undefined; let received: AbortSignal | undefined;
    const hung = vi.fn(async (config: Options) => { received = config?.signal ?? undefined; await new Promise<void>(resolve => { release = resolve; }); return response(config); });
    const timed = expect(f.request({ adapter: hung })).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(60000); await timed; expect(received?.aborted).toBe(true);
    release(); await vi.advanceTimersByTimeAsync(0); expect(hung).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid budgets and does not treat observer failure as a new provider request', async () => {
    const dispatch = vi.fn(async () => { throw Object.assign(new Error('unavailable'), { status: 503 }); });
    await expect(boundedGmailRequest(dispatch, () => undefined, { method: 'GET', maxRetries: 5 })).rejects.toThrow('budget');
    await expect(boundedGmailRequest(dispatch, () => undefined, { method: 'GET', maxElapsedMs: 0 })).rejects.toThrow('budget');
    expect(dispatch).not.toHaveBeenCalled();
    await expect(boundedGmailRequest(dispatch, () => undefined, { method: 'GET', onRetry: async () => { throw new Error('observer'); } })).rejects.toThrow('observer');
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});
