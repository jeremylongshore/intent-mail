import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
const root = mkdtempSync(join(tmpdir(), 'intentmail-runtime-')); const mask = process.umask();
const dbPath = join(root, 'mail.db'); const passwordFile = join(root, 'password'); const tokenFile = join(root, 'token');
const keyFile = join(root, 'master.key');
process.env.INTENTMAIL_DB_PATH = dbPath; process.env.INTENTMAIL_MASTER_KEY_FILE = keyFile;
delete process.env.INTENTMAIL_MASTER_KEY;
process.env.INTENTMAIL_ACCESS_TOKEN_FILE = tokenFile;
const { initDatabase, getDatabase, closeDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { createArchiveKeyFile } = await import('../storage/key-rotation.js');
const { createAccount } = await import('../storage/services/account-storage.js');
const { saveImapProfile } = await import('../storage/services/imap-profile.js');
const { checkCollectorRuntime, runtimeDiagnostics } = await import('./runtime-check.js');
const { issueAccessGrant, revokeAccessGrant, withAccessToken } = await import('./access.js');
const { guardProviderRequest } = await import('./provider-policy.js');
const { writeAccessTokenFile } = await import('./credential-file.js');
const { OutlookOAuth } = await import('../connectors/outlook/oauth.js');
const { OutlookClient } = await import('../connectors/outlook/client.js');
const { GmailOAuth } = await import('../connectors/gmail/oauth.js');
const { GmailClient } = await import('../connectors/gmail/client.js');
let grantId: string; let token: string;
beforeAll(async () => {
  createArchiveKeyFile(keyFile); await initDatabase(); runMigrations();
  createAccount({ provider: 'imap' as never, email: 'private_identity@example.invalid' });
  createAccount({ provider: 'gmail' as never, email: 'private_oauth@example.invalid', tokens: {
    accessToken: 'ACCESS_CANARY', refreshToken: 'REFRESH_CANARY', expiresAt: '2099-01-01' } });
  const { approveFixtureAccount } = await import('../../tests/helpers/account-permissions.js');
  approveFixtureAccount(1); approveFixtureAccount(2);
  writeFileSync(passwordFile, 'PASSWORD_CANARY', { mode: 0o600 }); chmodSync(passwordFile, 0o400);
  saveImapProfile(1, { host: 'imap.example.invalid', port: 993, tls: 'implicit', user: 'private_identity@example.invalid',
    password: { kind: 'file', path: passwordFile } });
  const grant = issueAccessGrant({ label: 'runtime fixture', accountIds: [1], capabilities: ['read', 'sync'] });
  grantId = grant.grant.id; token = grant.token;
  writeAccessTokenFile(tokenFile, token); chmodSync(tokenFile, 0o400); chmodSync(keyFile, 0o400);
});
afterAll(() => { closeDatabase(); process.umask(mask); delete process.env.INTENTMAIL_MASTER_KEY_FILE;
  delete process.env.INTENTMAIL_ACCESS_TOKEN_FILE; rmSync(root, { recursive: true, force: true }); });
function cli(args: string[]) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', ...args], { env: {
      PATH: process.env.PATH ?? '', HOME: root, INTENTMAIL_DB_PATH: dbPath, INTENTMAIL_MASTER_KEY_FILE: keyFile,
      INTENTMAIL_ACCESS_TOKEN_FILE: tokenFile }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    const timeout = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Runtime fixture timeout')); }, 20000);
    child.stdout.on('data', data => { stdout += String(data); }); child.stderr.on('data', data => { stderr += String(data); });
    child.on('error', error => { clearTimeout(timeout); reject(error); });
    child.on('close', code => { clearTimeout(timeout); resolve({ code, stdout, stderr }); });
  });
}
describe('unattended runtime and support boundaries', () => {
  it('boots headlessly with read-only systemd-style credentials and emits only metadata', async () => {
    const result = await cli(['runtime-check', '1']);
    if (process.getuid?.() === 0) { expect(result.code).toBe(1); return; }
    expect(result.code, result.stderr).toBe(0); expect(JSON.parse(result.stdout)).toMatchObject({ ready: true, accountId: 1 });
    expect(result.stdout + result.stderr).not.toContain('CANARY'); expect(result.stdout + result.stderr).not.toContain(token);
    const diagnostic = await cli(['diagnostics']); expect(diagnostic.code).toBe(0);
    expect(JSON.parse(diagnostic.stdout)).toMatchObject({ schemaVersion: 1, databaseSchema: 24, accounts: { total: 2, withOAuth: 1, withLegacyPlaintext: 0 } });
    for (const value of ['CANARY', 'private_identity', 'private_oauth', root, token]) expect(diagnostic.stdout).not.toContain(value);
    expect(JSON.stringify(runtimeDiagnostics())).not.toContain('CANARY');
    await expect(withAccessToken(token, () => runtimeDiagnostics())).rejects.toThrow('local OS owner');
  }, 30000);
  it('refuses a root runtime and unavailable secrets without retrying a different source', async () => {
    const uid = vi.spyOn(process, 'getuid').mockReturnValue(0);
    try { await expect(checkCollectorRuntime(1)).rejects.toThrow('non-root'); } finally { uid.mockRestore(); }
    unlinkSync(passwordFile);
    const result = await cli(['runtime-check', '1']); expect(result.code).toBe(1); expect(result.stdout).toBe('');
    writeFileSync(passwordFile, 'PASSWORD_CANARY', { mode: 0o600 });
    revokeAccessGrant(grantId);
    expect((await cli(['runtime-check', '1'])).code).toBe(1);
  }, 30000);
  it('rechecks archive key availability before a retained provider client can dispatch', async () => {
    const grant = issueAccessGrant({ label: 'provider fixture', accountIds: [2], capabilities: ['read'] });
    await withAccessToken(grant.token, () => guardProviderRequest('gmail', 'https://gmail.googleapis.com/gmail/v1/users/me/messages'));
    const key = readFileSync(keyFile);
    const oauth = new OutlookOAuth({ clientId: 'fixture', clientSecret: 'SYNTHETIC_CLIENT_SECRET', redirectUri: 'http://localhost/cb', tenantId: 'common' });
    oauth.setCredentials({ accessToken: 'ACCESS_CANARY', refreshToken: 'REFRESH_CANARY', expiresAt: '2099-01-01' });
    const fetch = vi.fn(async () => { unlinkSync(keyFile); return { status: 401, ok: false, headers: new Headers() } as Response; });
    vi.stubGlobal('fetch', fetch);
    try {
      await expect(withAccessToken(grant.token, () => new OutlookClient(oauth).getMessage('synthetic'))).rejects.toThrow('Archive key');
      expect(fetch).toHaveBeenCalledTimes(1); // No refresh-token request after key loss.
    } finally { vi.unstubAllGlobals(); }
    await expect(withAccessToken(grant.token, () => guardProviderRequest('gmail', 'https://gmail.googleapis.com/gmail/v1/users/me/messages'))).rejects.toThrow('Archive key');
    writeFileSync(keyFile, key, { mode: 0o600 });
    const gmail = new GmailOAuth({ clientId: 'fixture', clientSecret: 'SYNTHETIC_CLIENT_SECRET', redirectUri: 'http://localhost/cb' });
    new GmailClient(gmail);
    const adapter = vi.fn(async config => ({ status: 503, statusText: 'Synthetic unavailable', data: {}, headers: new Headers(), config }));
    await expect(withAccessToken(grant.token, () => gmail.getClient().transporter.request({
      url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/synthetic', method: 'GET', retry: true,
      retryConfig: { retry: 1, retryBackoff: async () => { unlinkSync(keyFile); } }, adapter,
    }))).rejects.toThrow('Archive key');
    expect(adapter).toHaveBeenCalledTimes(1);
    expect(getDatabase().prepare('SELECT COUNT(*) AS n FROM accounts').get()).toEqual({ n: 2 });
  });
});
