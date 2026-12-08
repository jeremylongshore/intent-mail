import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createServer, request } from 'node:http';
import { fork, spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
const root = mkdtempSync(join(tmpdir(), 'intentmail-oauth-consent-'));
const mask = process.umask(); process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
process.env.INTENTMAIL_MASTER_KEY_FILE = join(root, 'key'); writeFileSync(process.env.INTENTMAIL_MASTER_KEY_FILE, randomBytes(32).toString('hex'), { mode: 0o600 });
const { initDatabase, getDatabase, closeDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { issueAccessGrant, withAccessToken, revokeAccessGrant, withAccount } = await import('./access.js');
const { consentScopes, validateGrantedScopes, readConsent, consentStatus, requireConsent } = await import('./oauth-consent.js');
const { writeContentPolicy, requireIngestionPolicy } = await import('./content-policy.js');
const { beginConsent, getConsentSession, completeConsentCallback, shutdownConsentListeners, cancelConsentSession } = await import('../connectors/oauth-session.js');
const { startCallbackServer } = await import('../connectors/gmail/callback-server.js');
const { GmailOAuth } = await import('../connectors/gmail/oauth.js');
const { GmailClient } = await import('../connectors/gmail/client.js');
const { OutlookOAuth } = await import('../connectors/outlook/oauth.js');
const { refreshAccountTokens } = await import('../connectors/oauth-refresh.js');
const { createAccount, getAccountById, updateTokens } = await import('../storage/services/account-storage.js');
const { EmailProvider } = await import('../types/account.js');
const { getProviderClientForAccount } = await import('../connectors/provider-client.js');
const { guardProviderRequest } = await import('./provider-policy.js');
const { getMasterKey } = await import('../storage/token-crypto.js');
const { approveFixtureAccount } = await import('../../tests/helpers/account-permissions.js');
const { mailAuthStartTool } = await import('../mcp/tools/mail-auth-start.js');
const { mailAuthCompleteTool } = await import('../mcp/tools/mail-auth-complete.js');
const fetcher = vi.fn<typeof fetch>();
let token: string;
const tokens = () => ({ accessToken: 'SYNTHETIC_ACCESS_TOKEN_CANARY', refreshToken: 'SYNTHETIC_REFRESH_TOKEN_CANARY', expiresAt: new Date(Date.now() + 3600000).toISOString(), grantedScopes: consentScopes('gmail') });
async function port(): Promise<number> {
  const server = createServer(); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const value = (server.address() as AddressInfo).port; await new Promise<void>(r => server.close(() => r())); return value;
}
function callback(url: string, method = 'GET', headers: Record<string, string> = {}): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers }, res => { let body = ''; res.on('data', c => { body += String(c); }); res.on('end', () => resolve({ status: res.statusCode!, body, headers: res.headers })); });
    req.on('error', reject); req.end();
  });
}
function approveOAuth(accountId: number, profile: 'archive' | 'full' = 'archive') { approveFixtureAccount(accountId, profile); }
beforeAll(async () => {
  for (const name of ['GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET', 'OUTLOOK_CLIENT_ID', 'OUTLOOK_CLIENT_SECRET']) vi.stubEnv(name, 'synthetic');
  vi.stubEnv('OUTLOOK_TENANT_ID', 'common'); vi.stubGlobal('fetch', fetcher);
  await initDatabase(); runMigrations(); getMasterKey();
  token = issueAccessGrant({ label: 'registration fixture', accountIds: [], capabilities: ['manage-accounts'] }).token;
});
beforeEach(() => { fetcher.mockReset().mockRejectedValue(new Error('Unexpected network')); });
afterAll(() => { shutdownConsentListeners(); closeDatabase(); vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });
describe('consent scopes, state and headless callback', () => {
  it('requests only archive scopes by default, requires state and rejects extra granted privileges', () => {
    const state = randomBytes(32).toString('base64url');
    const gmail = new GmailOAuth({ clientId: 'synthetic', clientSecret: 'synthetic', redirectUri: 'http://127.0.0.1:3000/oauth/callback', scopes: consentScopes('gmail') });
    const graph = new OutlookOAuth({ clientId: 'synthetic', clientSecret: 'synthetic', tenantId: 'common', redirectUri: 'http://127.0.0.1:3000/oauth/callback' });
    for (const provider of [gmail, graph]) {
      const result = provider.getAuthorizationUrl(state); const url = new URL(result.url);
      expect(url.searchParams.get('state')).toBe(state); expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      expect(url.searchParams.get('scope')).not.toMatch(/modify|send|readwrite|compose|labels/i);
      expect(result.url).not.toContain(result.codeVerifier);
      expect(() => provider.getAuthorizationUrl('bad')).toThrow('session');
    }
    expect(consentScopes('outlook')).toContain('offline_access');
    expect(() => validateGrantedScopes('gmail', 'archive', [...consentScopes('gmail'), 'https://www.googleapis.com/auth/gmail.send'])).toThrow('renewal');
    expect(() => validateGrantedScopes('outlook', 'archive', ['Mail.ReadWrite', 'User.Read'])).toThrow('renewal');
    expect(validateGrantedScopes('outlook', 'archive', ['https://graph.microsoft.com/Mail.Read', 'User.Read'])).toEqual(['mail.read', 'user.read']);
    expect(() => validateGrantedScopes('gmail', 'archive', undefined)).toThrow('renewal');
  });
  it('corrects Google absolute expiry, preserves scope evidence and treats invalid expiry as expired', async () => {
    const oauth = new GmailOAuth({ clientId: 'synthetic', clientSecret: 'synthetic', redirectUri: 'http://127.0.0.1:3000/oauth/callback', scopes: consentScopes('gmail') });
    const expires = Date.now() + 3600000;
    vi.spyOn(oauth.getClient(), 'getToken').mockResolvedValueOnce({ tokens: { access_token: 'synthetic', refresh_token: 'synthetic-refresh', expiry_date: expires, scope: consentScopes('gmail').join(' ') }, res: null } as never);
    expect(Date.parse((await oauth.getTokensFromCode('SYNTHETIC_CODE', 'verifier')).expiresAt)).toBe(expires);
    vi.spyOn(oauth.getClient(), 'refreshAccessToken').mockResolvedValueOnce({ credentials: { access_token: 'synthetic2', expiry_date: expires }, res: null } as never);
    expect(Date.parse((await oauth.refreshAccessToken('synthetic-refresh')).expiresAt)).toBe(expires);
    expect(oauth.isTokenExpired({ ...tokens(), expiresAt: 'invalid' })).toBe(true);
    const graph = new OutlookOAuth({ clientId: 'synthetic', clientSecret: 'synthetic', tenantId: 'common', redirectUri: 'http://127.0.0.1:3000/oauth/callback' });
    expect(graph.isTokenExpired({ ...tokens(), expiresAt: 'invalid' })).toBe(true);
  });
  it('rejects wrong state, duplicates, methods and rebinding hosts without consuming a valid callback', async () => {
    const state = randomBytes(32).toString('base64url'); const received = vi.fn(async () => undefined); const expired = vi.fn();
    const listener = await startCallbackServer({ port: 0, state, receive: received, expired });
    const base = `http://127.0.0.1:${listener.port}/oauth/callback`;
    try {
      for (const url of [`${base}?state=bad&code=x`, `${base}?state=${state}&state=${state}&code=x`, `${base}?state=${state}&code=x&code=y`, `${base}?state=${state}&code=x&error=denied`]) expect((await callback(url)).status).toBe(400);
      expect((await callback(`${base}?state=${state}&code=x`, 'POST')).status).toBe(400);
      expect((await callback(`${base}?state=${state}&code=x`, 'GET', { Host: 'evil.example.invalid' })).status).toBe(400);
      expect(received).not.toHaveBeenCalled();
      const response = await callback(`${base}?state=${state}&error=denied&error_description=%3Cscript%3ECANARY%3C%2Fscript%3E`);
      expect(response.status).toBe(200); expect(response.body).not.toContain('CANARY'); expect(response.headers['cache-control']).toBe('no-store');
      expect(received).toHaveBeenCalledExactlyOnceWith({ code: undefined, error: 'denied' });
    } finally { listener.close(); }
    const timeout = await startCallbackServer({ port: 0, state, timeoutMs: 20, receive: received, expired });
    await vi.waitFor(() => expect(expired).toHaveBeenCalledOnce()); timeout.close();
  });
  it('completes a real loopback flow, stores encrypted tokens, binds the session to its grant and denies replay', async () => {
    const exchange = vi.spyOn(GmailOAuth.prototype, 'getTokensFromCode').mockResolvedValueOnce(tokens());
    const profile = vi.spyOn(GmailClient.prototype, 'getUserProfile').mockResolvedValueOnce({ emailAddress: 'new@example.invalid', messagesTotal: 1 });
    const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined); const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const flow = await withAccessToken(token, () => beginConsent({ provider: 'gmail', port: 0 } as never)).catch(() => null); expect(flow).toBeNull();
      const started = await withAccessToken(token, () => beginConsent({ provider: 'gmail', port: awaitPort }));
      const state = new URL(started.authUrl).searchParams.get('state')!;
      const row = getDatabase().prepare('SELECT verifier FROM oauth_sessions WHERE id=?').get(started.sessionId) as { verifier: string };
      expect(row.verifier).toMatch(/^enc:v1:/); expect(JSON.stringify(started)).not.toContain('codeVerifier');
      const other = issueAccessGrant({ label: 'other registration', accountIds: [], capabilities: ['manage-accounts'] });
      await expect(withAccessToken(other.token, () => getConsentSession(started.sessionId))).rejects.toThrow('session');
      expect((await callback(`${started.redirectUri}?state=bad&code=SYNTHETIC_CODE_CANARY`)).status).toBe(400); expect(exchange).not.toHaveBeenCalled();
      const response = await callback(`${started.redirectUri}?state=${state}&code=SYNTHETIC_CODE_CANARY`);
      expect(response.status).toBe(200); expect(response.body).not.toContain('CANARY');
      const result = await withAccessToken(token, () => getConsentSession(started.sessionId)); expect(result.status).toBe('complete');
      expect(readConsent(result.accountId!)?.profile).toBe('archive');
      expect(() => requireIngestionPolicy(result.accountId!)).toThrow('disclosure');
      const account = getDatabase().prepare('SELECT access_token,refresh_token FROM accounts WHERE id=?').get(result.accountId!);
      expect(JSON.stringify(account)).not.toContain('CANARY');
      await expect(withAccessToken(token, () => completeConsentCallback(started.sessionId, state, { code: 'replay' }))).rejects.toThrow('session');
      expect(exchange).toHaveBeenCalledTimes(1); expect(profile).toHaveBeenCalledTimes(1);
      expect(JSON.stringify([...logs.mock.calls, ...errors.mock.calls])).not.toContain('CANARY');
    } finally { exchange.mockRestore(); profile.mockRestore(); logs.mockRestore(); errors.mockRestore(); }
  });
  it('denies expired and revoked sessions before exchanging any code and keeps PKCE out of tool output', async () => {
    const exchange = vi.spyOn(GmailOAuth.prototype, 'getTokensFromCode');
    try {
      const grant = issueAccessGrant({ label: 'revoked registration', accountIds: [], capabilities: ['manage-accounts'] });
      const started = await withAccessToken(grant.token, () => beginConsent({ port: awaitPort }));
      revokeAccessGrant(grant.grant.id);
      expect((await callback(`${started.redirectUri}?state=${new URL(started.authUrl).searchParams.get('state')}&code=SYNTHETIC_CODE_CANARY`)).status).toBe(400);
      expect(exchange).not.toHaveBeenCalled();
      const tool = await withAccessToken(token, () => mailAuthStartTool.handler({ provider: 'gmail', port: awaitPort }));
      const flow = JSON.parse(tool.content[0].text); expect(JSON.stringify(flow)).not.toContain('codeVerifier');
      getDatabase().prepare('UPDATE oauth_sessions SET expires_at=0 WHERE id=?').run(flow.sessionId);
      const status = await withAccessToken(token, () => mailAuthCompleteTool.handler({ sessionId: flow.sessionId }));
      expect(JSON.parse(status.content[0].text).status).toBe('expired');
      await expect(withAccessToken(token, () => completeConsentCallback(flow.sessionId, new URL(flow.authUrl).searchParams.get('state')!, { code: 'bad' }))).rejects.toThrow('session');
      await withAccessToken(token, () => cancelConsentSession(flow.sessionId));
      await expect(withAccessToken(token, () => mailAuthCompleteTool.handler({ code: 'legacy', codeVerifier: 'secret' }))).rejects.toThrow('Invalid request');
      expect(exchange).not.toHaveBeenCalled();
    } finally { exchange.mockRestore(); }
  });
});
describe('headless CLI consent', () => {
  it('completes from a browser callback while credentials and verifier remain out of CLI output', async () => {
    const tokenFile = join(root, 'registration.token'); writeFileSync(tokenFile, token, { mode: 0o600 });
    const child = spawn(process.execPath, ['--import', 'tsx', 'tests/helpers/oauth-cli-worker.ts', 'auth', 'connect', 'gmail', '--port', String(await port())], {
      env: { PATH: process.env.PATH, HOME: root, INTENTMAIL_DB_PATH: join(root, 'mail.db'), INTENTMAIL_MASTER_KEY_FILE: join(root, 'key'),
        INTENTMAIL_ACCESS_TOKEN_FILE: tokenFile, GMAIL_CLIENT_ID: 'synthetic', GMAIL_CLIENT_SECRET: 'synthetic' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = ''; let stderr = ''; child.stdout.on('data', data => { stdout += String(data); }); child.stderr.on('data', data => { stderr += String(data); });
    const done = new Promise<number | null>((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    try {
      await vi.waitFor(() => expect(stdout, stderr).toContain('authUrl'), { timeout: 20000 });
      const flow = JSON.parse(stdout.trim().split('\n')[0]);
      expect((await callback(`${flow.redirectUri}?state=${new URL(flow.authUrl).searchParams.get('state')}&code=SYNTHETIC_CLI_CODE_CANARY`)).status).toBe(200);
      expect(await done).toBe(0); expect(JSON.parse(stdout.trim().split('\n').at(-1)!)).toMatchObject({ status: 'complete', profile: 'archive' });
      expect(stdout + stderr).not.toContain('CANARY'); expect(stdout + stderr).not.toContain('codeVerifier');
      expect(stdout + stderr).not.toContain(token);
    } finally { if (child.exitCode === null) child.kill('SIGKILL'); }
  }, 30000);
});
// Each suite uses a temporary free loopback port, not a live callback registration.
let awaitPort: number;
beforeAll(async () => { awaitPort = await port(); });
describe('consent enforcement, refresh serialization and actionable status', () => {
  function account(email: string, expired = true) {
    const a = createAccount({ provider: EmailProvider.OUTLOOK, email, tokens: { ...tokens(), expiresAt: new Date(Date.now() + (expired ? -1000 : 3600000)).toISOString() } });
    approveOAuth(a.id); return a;
  }
  it('requires explicit policy before ingestion and exports, independently of token capabilities', async () => {
    const a = createAccount({ provider: EmailProvider.IMAP, email: 'managed@example.invalid' });
    const grant = issueAccessGrant({ label: 'managed collector', accountIds: [a.id], capabilities: ['read', 'sync', 'export'] });
    expect(() => requireIngestionPolicy(a.id)).toThrow('disclosure');
    const { requireAccess } = await import('./access.js');
    await expect(withAccessToken(grant.token, () => requireAccess('export'))).rejects.toThrow('disclosure');
    writeContentPolicy(a.id, { archive: { ownership: 'managed', allowed: true, approvalReference: 'synthetic authorization record' }, exportsAllowed: false });
    await withAccessToken(grant.token, () => requireIngestionPolicy(a.id));
    await expect(withAccessToken(grant.token, () => requireAccess('export'))).rejects.toThrow('disclosure');
    writeContentPolicy(a.id, { exportsAllowed: true });
    expect(() => requireIngestionPolicy(a.id)).toThrow('disclosure');
  });
  it('rejects in-flight Graph discovery after managed-account approval is revoked', async () => {
    const a = account('managed-sync@example.invalid', false);
    const { OutlookSync } = await import('../connectors/outlook/sync.js');
    const grant = issueAccessGrant({ label: 'collector', accountIds: [a.id], capabilities: ['read', 'sync'] });
    const listFolderPage = vi.fn(async () => {
      getDatabase().prepare("UPDATE account_content_policy SET policy='{}' WHERE account_id=?").run(a.id);
      return { value: [{ id: 'must-not-store', toRecipients: [], from: { emailAddress: { address: 'sender@example.invalid' } },
        body: { contentType: 'text', content: 'private body' }, receivedDateTime: new Date().toISOString(), subject: 'private subject' }] };
    });
    const client = { listFolderPage, bindArchiveAccount: vi.fn(() => client) };
    const sync = new OutlookSync(client as never, a.id);
    await expect(withAccessToken(grant.token, () => withAccount(a.id, () => sync.initialSync()))).rejects.toThrow('disclosure');
    expect(listFolderPage).toHaveBeenCalledOnce();
    expect(client.bindArchiveAccount).toHaveBeenCalledWith(a.id);
    expect(getDatabase().prepare('SELECT count(*) AS n FROM emails WHERE account_id=?').get(a.id)).toEqual({ n: 0 });
  });
  it('does not treat an application write/send grant as provider consent', async () => {
    const a = account('readonly@example.invalid', false);
    const grant = issueAccessGrant({ label: 'application full rights', accountIds: [a.id], capabilities: ['read', 'write', 'send'] });
    await expect(withAccessToken(grant.token, () => withAccount(a.id, () => getProviderClientForAccount(a.id, 'send')))).rejects.toThrow('consent');
    await expect(withAccessToken(grant.token, () => withAccount(a.id, () => guardProviderRequest('outlook', 'https://graph.microsoft.com/v1.0/me/messages/one', 'PATCH')))).rejects.toThrow('consent');
    expect(fetcher).not.toHaveBeenCalled(); expect(requireConsent(a.id).profile).toBe('archive');
  });
  it('serializes simultaneous refreshes, persists rotated tokens once and lets another account progress', async () => {
    const a = account('race@example.invalid'); const b = account('healthy@example.invalid');
    fetcher.mockImplementation(async (_input, init) => {
      expect(String(init?.body)).not.toMatch(/Mail.Send|Mail.ReadWrite/);
      await new Promise(resolve => setTimeout(resolve, 80));
      return Response.json({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600, scope: 'Mail.Read User.Read' });
    });
    const values = await Promise.all([refreshAccountTokens(a.id), refreshAccountTokens(a.id), refreshAccountTokens(b.id)]);
    expect(fetcher).toHaveBeenCalledTimes(2); expect(values.every(v => v.refreshToken === 'new-refresh')).toBe(true);
    expect(getAccountById(a.id, true)?.tokens?.refreshToken).toBe('new-refresh');
    expect(getDatabase().prepare('SELECT count(*) AS n FROM oauth_refresh_leases').get()).toEqual({ n: 0 });
  });
  it('rejects a stale refresh result after another token update and recovers expired leases', async () => {
    const a = account('stale@example.invalid');
    let finish!: () => void; const barrier = new Promise<void>(resolve => { finish = resolve; });
    fetcher.mockImplementationOnce(async () => { await barrier; return Response.json({ access_token: 'stale-result', refresh_token: 'stale-refresh', expires_in: 3600 }); });
    const pending = refreshAccountTokens(a.id); const denied = expect(pending).rejects.toThrow('busy');
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    updateTokens({ accountId: a.id, tokens: { ...tokens(), accessToken: 'owner-replacement' } }); finish(); await denied;
    expect(getAccountById(a.id, true)?.tokens?.accessToken).toBe('owner-replacement');
    updateTokens({ accountId: a.id, tokens: { ...tokens(), expiresAt: new Date(0).toISOString() } });
    getDatabase().prepare('INSERT INTO oauth_refresh_leases(account_id,owner,expires_at) VALUES(?,?,0)').run(a.id, 'dead-worker');
    fetcher.mockResolvedValueOnce(Response.json({ access_token: 'recovered', expires_in: 3600 }));
    expect((await refreshAccountTokens(a.id)).accessToken).toBe('recovered');
  });
  it('shares the refresh lease across independent Node processes', async () => {
    const a = account('process-race@example.invalid'); let requests = 0;
    const children = [0, 1].map(() => fork('tests/helpers/oauth-refresh-worker.ts', [String(a.id)], {
      execArgv: ['--import', 'tsx'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { PATH: process.env.PATH, HOME: root, INTENTMAIL_DB_PATH: join(root, 'mail.db'),
        INTENTMAIL_MASTER_KEY_FILE: join(root, 'key'), OUTLOOK_CLIENT_ID: 'synthetic', OUTLOOK_CLIENT_SECRET: 'synthetic' },
    }));
    const ready: Promise<void>[] = []; const complete: Promise<void>[] = [];
    for (const child of children) {
      ready.push(new Promise((resolve, reject) => {
        child.on('error', reject); child.on('message', message => { if ((message as { kind: string }).kind === 'ready') resolve(); });
      }));
      complete.push(new Promise((resolve, reject) => {
        let success = false;
        child.on('error', reject);
        child.on('message', message => { const m = message as { kind: string; success?: boolean };
          if (m.kind === 'request') requests++; if (m.kind === 'done') success = m.success === true; });
        child.on('exit', code => { if (code === 0 && success) resolve(); else reject(new Error('Refresh worker failed')); });
      }));
    }
    try {
      await Promise.all(ready); for (const child of children) child.send('go'); await Promise.all(complete);
      expect(requests).toBe(1); expect(getAccountById(a.id, true)?.tokens?.refreshToken).toBe('synthetic-cross-process-refresh');
    } finally { for (const child of children) if (child.exitCode === null) child.kill('SIGKILL'); }
  }, 20000);
  it('detects a peer commit between reading token bytes and reading the revision', async () => {
    const a = account('snapshot-race@example.invalid'); const barrier = join(root, 'snapshot-continue'); let requests = 0;
    const child = fork('tests/helpers/oauth-refresh-worker.ts', [String(a.id), barrier], {
      execArgv: ['--import', 'tsx'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { PATH: process.env.PATH, HOME: root, INTENTMAIL_DB_PATH: join(root, 'mail.db'), INTENTMAIL_MASTER_KEY_FILE: join(root, 'key'),
        OUTLOOK_CLIENT_ID: 'synthetic', OUTLOOK_CLIENT_SECRET: 'synthetic' },
    });
    const done = new Promise<void>((resolve, reject) => {
      let success = false; child.on('error', reject);
      child.on('message', message => { const m = message as { kind: string; success?: boolean };
        if (m.kind === 'ready') child.send('go');
        if (m.kind === 'request') requests++;
        if (m.kind === 'snapshot-gap') {
          try {
            updateTokens({ accountId: a.id, tokens: { ...tokens(), accessToken: 'synthetic-cross-process-access', refreshToken: 'peer-wins' } });
            writeFileSync(barrier, 'continue', { mode: 0o600 });
          } catch (error) { reject(error); }
        }
        if (m.kind === 'done') success = m.success === true;
      });
      child.on('exit', code => { if (code === 0 && success) resolve(); else reject(new Error('Snapshot worker failed')); });
    });
    try { await done; expect(requests).toBe(0); expect(getAccountById(a.id, true)?.tokens?.refreshToken).toBe('peer-wins'); }
    finally { if (child.exitCode === null) child.kill('SIGKILL'); }
  }, 20000);
  it('routes a real Graph 401 retry through the shared refresh coordinator', async () => {
    const a = account('graph-retry@example.invalid', false);
    fetcher.mockResolvedValueOnce(Response.json({}, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ access_token: 'after-401', refresh_token: 'rotated-401', expires_in: 3600 }))
      .mockResolvedValueOnce(Response.json({ id: 'synthetic-message' }));
    const grant = issueAccessGrant({ label: 'retry fixture', accountIds: [a.id], capabilities: ['read'] });
    await withAccessToken(grant.token, () => withAccount(a.id, async () => {
      const provider = await getProviderClientForAccount(a.id);
      expect((await provider.outlook!.getMessage('synthetic-message')).id).toBe('synthetic-message');
    }));
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(getAccountById(a.id, true)?.tokens?.refreshToken).toBe('rotated-401');
  });
  it('uses the coordinated refresh handler for Google SDK implicit expiry refresh', async () => {
    const a = createAccount({ provider: EmailProvider.GMAIL, email: 'google-sdk@example.invalid', tokens: { ...tokens(), expiresAt: new Date(0).toISOString() } });
    approveOAuth(a.id);
    const oauth = new GmailOAuth({ clientId: 'synthetic', clientSecret: 'synthetic', redirectUri: 'http://127.0.0.1/cb' });
    oauth.bindAccountRefresh(() => refreshAccountTokens(a.id, oauth.getCredentials()?.accessToken));
    oauth.setCredentials(getAccountById(a.id, true)!.tokens!);
    const refresh = vi.spyOn(GmailOAuth.prototype, 'refreshAccessToken').mockResolvedValue({ ...tokens(), accessToken: 'sdk-refreshed' });
    try {
      expect(oauth.getClient().credentials.refresh_token).toBeUndefined();
      expect((await oauth.getClient().getAccessToken()).token).toBe('sdk-refreshed');
      expect(refresh).toHaveBeenCalledOnce(); expect(getAccountById(a.id, true)?.tokens?.accessToken).toBe('sdk-refreshed');
    } finally { refresh.mockRestore(); }
  });
  it('discards a refreshed token if the initiating grant is revoked while awaiting the provider', async () => {
    const a = account('refresh-revoked-grant@example.invalid');
    const grant = issueAccessGrant({ label: 'revoking refresh', accountIds: [a.id], capabilities: ['read'] });
    fetcher.mockImplementationOnce(async () => {
      revokeAccessGrant(grant.grant.id);
      return Response.json({ access_token: 'must-not-persist', refresh_token: 'must-not-persist', expires_in: 3600 });
    });
    await expect(withAccessToken(grant.token, () => withAccount(a.id, () => refreshAccountTokens(a.id)))).rejects.toThrow('Access denied');
    expect(getAccountById(a.id, true)?.tokens?.accessToken).toBe(tokens().accessToken);
    expect(getDatabase().prepare('SELECT count(*) AS n FROM oauth_refresh_leases WHERE account_id=?').get(a.id)).toEqual({ n: 0 });
  });
  it('turns revoked provider consent into a safe actionable status without returning provider errors', async () => {
    const a = account('revoked@example.invalid');
    expect(consentStatus(a.id).status).toBe('refresh_due');
    fetcher.mockResolvedValueOnce(Response.json({ error: 'invalid_grant', error_description: 'SYNTHETIC_SECRET_ERROR_CANARY' }, { status: 400 }));
    await expect(refreshAccountTokens(a.id)).rejects.toThrow('renewal');
    expect(consentStatus(a.id)).toMatchObject({ status: 'reauthorize', nextAction: 'auth connect --account' });
    await expect(refreshAccountTokens(a.id)).rejects.toThrow('renewal'); expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(consentStatus(a.id))).not.toContain('CANARY');
  });
});
