import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';

const root = mkdtempSync(join(tmpdir(), 'intentmail-failure-policy-'));
const mask = process.umask(); process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db'); process.env.INTENTMAIL_MASTER_KEY = 'c'.repeat(64);
const { initDatabase, closeDatabase, getDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { createAccount } = await import('../storage/services/account-storage.js');
const { EmailProvider } = await import('../types/account.js');
const { runAccountSync, acquireSyncLease, releaseSyncLease, recordSyncTurnFailure } = await import('./account-lease.js');
const { getSyncSchedule, resumeAccountSync } = await import('./schedule.js');
const { finishSyncLease, classifySyncFailure } = await import('./failure-policy.js');
const { AccessDeniedError, issueAccessGrant, withAccessToken, withAccount } = await import('../security/access.js');
const { DisclosureDeniedError } = await import('../security/content-policy.js');
const { SecretUnavailableError } = await import('../security/secret-source.js');
const { ConsentError } = await import('../security/oauth-consent.js');
const { RetryDeferredError } = await import('../connectors/shared/retry.js');
const { GmailSync } = await import('../connectors/gmail/sync.js');
const { OutlookSync } = await import('../connectors/outlook/sync.js');
const { approveFixtureAccount } = await import('../../tests/helpers/account-permissions.js');
const { mailSyncScheduleTool } = await import('../mcp/tools/mail-sync-schedule.js');
const { mailSyncResumeTool } = await import('../mcp/tools/mail-sync-resume.js');
const { writeAccessTokenFile } = await import('../security/credential-file.js');
let sequence = 0;
function account(provider = EmailProvider.IMAP) {
  const id = createAccount({ provider, email: `synthetic-${++sequence}@example.invalid`,
    ...(provider === EmailProvider.IMAP ? {} : { tokens: { accessToken: 'synthetic', refreshToken: 'synthetic-refresh', expiresAt: '2099-01-01T00:00:00Z' } }) }).id;
  approveFixtureAccount(id, 'archive'); return id;
}
const providerError = (status: number) => Object.assign(new Error('CANARY private provider body'), { status });
beforeAll(async () => { await initDatabase(); runMigrations(); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
afterAll(() => { closeDatabase(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });

describe('durable account failure recovery', () => {
  it('backs off 5xx and socket loss across restart, bounds increasing jitter and resets after success', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-08T12:00:00Z'));
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const id = account();
    for (let attempt = 1; attempt <= 12; attempt++) {
      const now = Date.now();
      const failure = attempt % 2 ? providerError(503) : Object.assign(new Error('socket'), { code: 'ECONNRESET' });
      await expect(runAccountSync(id, async () => { throw failure; })).rejects.toBe(failure);
      const scheduled = getSyncSchedule(id);
      expect(scheduled).toMatchObject({ status: 'deferred', failureCount: attempt, failureCode: 'TRANSIENT' });
      const ceiling = Math.min(300000, 1000 * 2 ** attempt);
      expect(scheduled.nextAttemptAt! - now).toBe(ceiling * 0.75);
      if (attempt === 1) { closeDatabase(); await initDatabase(); }
      const dispatch = vi.fn(async () => undefined);
      await expect(runAccountSync(id, dispatch)).rejects.toMatchObject({ code: 'SYNC_DEFERRED' });
      expect(dispatch).not.toHaveBeenCalled();
      vi.setSystemTime(scheduled.nextAttemptAt!);
    }
    expect(await runAccountSync(id, async () => 'recovered')).toBe('recovered');
    expect(getSyncSchedule(id)).toMatchObject({ status: 'ready', failureCount: 0, failureCode: null });
  });

  it('preserves Retry-After through manual resume, credential recovery and stale worker cleanup', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-08T12:00:00Z'));
    const id = account(); const due = Date.now() + 3600000;
    const old = acquireSyncLease(id);
    finishSyncLease(old, { code: 'AUTH_REQUIRED', blocked: true, retryAt: due });
    expect(getSyncSchedule(id)).toMatchObject({ status: 'blocked', nextAttemptAt: null, providerRetryAt: due });
    // A new credential revision commits recovery even when provider throttling still prevents admission.
    getDatabase().prepare('UPDATE accounts SET token_revision=token_revision+1 WHERE id=?').run(id);
    await expect(runAccountSync(id, async () => undefined)).rejects.toMatchObject({ code: 'SYNC_DEFERRED', retryAt: due });
    expect(getDatabase().prepare('SELECT blocked_revision FROM sync_schedule WHERE account_id=?').get(id)).toEqual({ blocked_revision: null });
    expect(resumeAccountSync(id)).toMatchObject({ status: 'deferred', providerRetryAt: due, nextAttemptAt: due });
    vi.setSystemTime(due);
    const replacement = acquireSyncLease(id);
    finishSyncLease(old, { code: 'AUTH_REQUIRED', blocked: true, retryAt: due + 999999 });
    expect(getSyncSchedule(id)).toMatchObject({ status: 'running', failureCount: 0, providerRetryAt: due });
    releaseSyncLease(replacement);
    expect(getSyncSchedule(id)).toMatchObject({ status: 'ready', failureCount: 0 });
  });

  it('blocks revoked credentials before Gmail or Graph factories and retries only after repair', async () => {
    for (const provider of [EmailProvider.GMAIL, EmailProvider.OUTLOOK]) {
      const id = account(provider);
      const factory = vi.fn(async (): Promise<never> => { throw new ConsentError('OAUTH_REAUTHORIZE_REQUIRED'); });
      const sync = provider === EmailProvider.GMAIL ? new GmailSync(factory, id) : new OutlookSync(factory, id);
      await expect(sync.run()).rejects.toMatchObject({ code: 'OAUTH_REAUTHORIZE_REQUIRED' });
      closeDatabase(); await initDatabase();
      await expect(sync.run()).rejects.toMatchObject({ code: 'SYNC_BLOCKED' });
      expect(factory).toHaveBeenCalledTimes(1);
      getDatabase().prepare('UPDATE account_consent SET revision=revision+1 WHERE account_id=?').run(id);
      await expect(sync.run()).rejects.toMatchObject({ code: 'OAUTH_REAUTHORIZE_REQUIRED' });
      expect(factory).toHaveBeenCalledTimes(2);
      expect(resumeAccountSync(id)).toMatchObject({ status: 'ready' });
      await expect(sync.run({ maxMessages: 0 })).rejects.toMatchObject({ reason: 'INVALID_LIMIT' });
      expect(factory).toHaveBeenCalledTimes(2);
    }
  });

  it('lets healthy accounts progress alongside throttles, 5xx, socket loss and revoked tokens', async () => {
    const failures = [new RetryDeferredError(429, Date.now() + 3600000), providerError(503),
      Object.assign(new Error('socket'), { code: 'ECONNRESET' }), new ConsentError('OAUTH_REAUTHORIZE_REQUIRED')];
    const ids = failures.map(() => account()); const healthy = account();
    const results = await Promise.allSettled([...ids.map((id, i) => runAccountSync(id, async () => { throw failures[i]; })),
      runAccountSync(healthy, async () => 'healthy')]);
    expect(results.slice(0, 4).every(r => r.status === 'rejected')).toBe(true);
    expect(results[4]).toEqual({ status: 'fulfilled', value: 'healthy' });
    expect(ids.map(id => getSyncSchedule(id).failureCode)).toEqual(['THROTTLED', 'TRANSIENT', 'TRANSIENT', 'AUTH_REQUIRED']);
    expect(getSyncSchedule(healthy).status).toBe('ready');
  });

  it('bounds a hung native client factory and fences its late result before any provider dispatch', async () => {
    const id = account(EmailProvider.GMAIL);
    let resolve!: (client: import('../connectors/gmail/client.js').GmailClient) => void;
    const factory = vi.fn(() => new Promise<import('../connectors/gmail/client.js').GmailClient>(done => { resolve = done; }));
    const sync = new GmailSync(factory, id);
    await expect(sync.run({ maxElapsedMs: 30 })).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(getSyncSchedule(id)).toMatchObject({ status: 'deferred', failureCode: 'TRANSIENT' });
    await expect(sync.run()).rejects.toMatchObject({ code: 'SYNC_DEFERRED' });
    expect(factory).toHaveBeenCalledTimes(1);
    const dispatch = vi.fn();
    resolve({ getProfile: dispatch } as unknown as import('../connectors/gmail/client.js').GmailClient);
    await new Promise<void>(done => setImmediate(done));
    expect(dispatch).not.toHaveBeenCalled();
    expect(getDatabase().prepare('SELECT 1 FROM sync_cursors WHERE account_id=?').get(id)).toBeUndefined();
  });

  it('retains partial folder failures once per turn and isolates request denials and cancellation', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-08T12:00:00Z'));
    const id = account();
    expect(await runAccountSync(id, async () => {
      recordSyncTurnFailure(providerError(503)); recordSyncTurnFailure(providerError(503)); return 'healthy folder committed';
    })).toBe('healthy folder committed');
    const failed = getSyncSchedule(id); expect(failed.failureCount).toBe(1);
    vi.setSystemTime(failed.nextAttemptAt!);
    for (const denied of [new AccessDeniedError(), new DisclosureDeniedError(), Object.assign(new RangeError('invalid limit'), { code: 'INVALID_LIMIT' })]) {
      await expect(runAccountSync(id, async () => { throw denied; })).rejects.toBe(denied);
      expect(getSyncSchedule(id)).toMatchObject({ failureCount: 1, failureCode: 'TRANSIENT' });
    }
    const controller = new AbortController();
    await expect(runAccountSync(id, async signal => { controller.abort(new Error('shutdown')); signal.throwIfAborted(); }, { signal: controller.signal })).rejects.toThrow('shutdown');
    expect(getSyncSchedule(id).failureCount).toBe(1);
    await runAccountSync(id, async () => 'success'); expect(getSyncSchedule(id).failureCount).toBe(0);
  });

  it('does not suspend repaired credentials when an older request fails after revision replacement', async () => {
    const id = account();
    await expect(runAccountSync(id, async () => {
      getDatabase().prepare('UPDATE accounts SET token_revision=token_revision+1 WHERE id=?').run(id);
      throw providerError(401);
    })).rejects.toMatchObject({ status: 401 });
    expect(getSyncSchedule(id)).toMatchObject({ status: 'ready', failureCount: 0 });
    await expect(runAccountSync(id, async () => { throw new SecretUnavailableError(); })).rejects.toThrow();
    expect(getSyncSchedule(id)).toMatchObject({ status: 'blocked', failureCode: 'SECRET_UNAVAILABLE' });
    expect(resumeAccountSync(id).status).toBe('ready');
    expect(await runAccountSync(id, async () => 'repaired external secret')).toBe('repaired external secret');
  });

  it('enforces account and capability scope on inspection/resume without exposing secrets', async () => {
    const id = account(); const foreign = account();
    await expect(runAccountSync(id, async () => { throw providerError(401); })).rejects.toThrow();
    const read = issueAccessGrant({ label: 'read', accountIds: [id], capabilities: ['read'] });
    const sync = issueAccessGrant({ label: 'sync', accountIds: [id], capabilities: ['read', 'sync'] });
    await withAccessToken(read.token, async () => {
      const result = await mailSyncScheduleTool.handler({ accountId: id });
      expect(result.content[0].text).toContain('AUTH_REQUIRED');
      expect(result.content[0].text).not.toMatch(/CANARY|revision|owner/);
      await expect(mailSyncResumeTool.handler({ accountId: id })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      await withAccount(id, async () => expect(() => resumeAccountSync(id)).toThrow(AccessDeniedError));
      for (const accountId of [foreign, 999999]) await expect(mailSyncScheduleTool.handler({ accountId })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    });
    await withAccessToken(sync.token, () => mailSyncResumeTool.handler({ accountId: id }));
    const lease = acquireSyncLease(id);
    await withAccessToken(sync.token, async () => {
      await expect(mailSyncResumeTool.handler({ accountId: id })).rejects.toMatchObject({ code: 'SYNC_IN_PROGRESS' });
    });
    releaseSyncLease(lease);
  });

  it('classifies numeric HTTP codes, Google quota reasons and safe IMAP failures', () => {
    expect(classifySyncFailure(Object.assign(new Error(), { code: 503 }))).toEqual({ code: 'TRANSIENT' });
    expect(classifySyncFailure(Object.assign(new Error(), { response: { status: 403, data: { error: { errors: [{ reason: 'rateLimitExceeded' }] } } } }))).toMatchObject({ code: 'THROTTLED' });
    expect(classifySyncFailure(providerError(403))).toEqual({ code: 'AUTH_REQUIRED', blocked: true });
    expect(classifySyncFailure(Object.assign(new Error(), { code: 'IMAP_AUTH_REQUIRED' }))).toEqual({ code: 'AUTH_REQUIRED', blocked: true });
    expect(classifySyncFailure(Object.assign(new Error(), { code: 'IMAP_CONFIGURATION_INVALID' }))).toEqual({ code: 'CONFIGURATION', blocked: true });
  });

  it('retains the strongest partial failure and every observed provider deadline', async () => {
    const id = account(); const due = Date.now() + 3600000;
    await expect(runAccountSync(id, async () => {
      recordSyncTurnFailure(providerError(401));
      recordSyncTurnFailure(new RetryDeferredError(429, due));
      throw new RetryDeferredError(503, due + 1000);
    })).rejects.toMatchObject({ retryAt: due + 1000 });
    expect(getSyncSchedule(id)).toMatchObject({ status: 'blocked', failureCode: 'AUTH_REQUIRED', failureCount: 1, providerRetryAt: due + 1000 });
    expect(resumeAccountSync(id)).toMatchObject({ status: 'deferred', nextAttemptAt: due + 1000 });
  });

  it('inspects and resumes through the actual credential-file CLI', async () => {
    const id = account(); await expect(runAccountSync(id, async () => { throw providerError(401); })).rejects.toThrow();
    const grant = issueAccessGrant({ label: 'cli', accountIds: [id], capabilities: ['read', 'sync'] });
    const tokenFile = join(root, 'cli-token'); writeAccessTokenFile(tokenFile, grant.token);
    const cli = (command: string, accountId = id) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', 'sync', command, String(accountId)], {
        env: { PATH: process.env.PATH, HOME: root, INTENTMAIL_DB_PATH: join(root, 'mail.db'), INTENTMAIL_ACCESS_TOKEN_FILE: tokenFile },
        stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000,
      });
      let stdout = ''; let stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', reject); child.on('exit', code => resolve({ code, stdout, stderr }));
    });
    const inspected = await cli('schedule'); expect(inspected.code).toBe(0); expect(JSON.parse(inspected.stdout).status).toBe('blocked');
    const resumed = await cli('resume'); expect(resumed.code).toBe(0); expect(JSON.parse(resumed.stdout).status).toBe('ready');
    const denied = await cli('resume', 999999); expect(denied.code).not.toBe(0);
    expect([inspected, resumed, denied].map(r => r.stdout + r.stderr).join('')).not.toContain(grant.token);
  }, 20000);
});
