import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { scriptedTransport } from '../../tests/qualification/transports.js';
vi.mock('../connectors/provider-client.js', () => ({ getProviderClientForAccount: vi.fn() }));
const root = mkdtempSync(join(tmpdir(), 'intentmail-live-smoke-test-')); const mask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db'); process.env.INTENTMAIL_MASTER_KEY = 'f'.repeat(64);
const { initDatabase, closeDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { createAccount } = await import('../storage/services/account-storage.js');
const { issueAccessGrant, withAccessToken, withAccount, revokeAccessGrant } = await import('../security/access.js');
const { approveFixtureAccount } = await import('../../tests/helpers/account-permissions.js');
const { GmailOAuth } = await import('../connectors/gmail/oauth.js');
const { GmailClient } = await import('../connectors/gmail/client.js');
const { getProviderClientForAccount } = await import('../connectors/provider-client.js');
const { providerSmoke } = await import('./provider-smoke.js');
beforeAll(async () => { await initDatabase(); runMigrations(); vi.stubGlobal('fetch', async () => { throw new Error('Live network forbidden in fixture'); }); });
afterEach(() => vi.mocked(getProviderClientForAccount).mockReset());
afterAll(() => { closeDatabase(); vi.unstubAllGlobals(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });
let sequence = 0;
function fixture() {
  const credentials = { accessToken: 'synthetic', refreshToken: 'synthetic', expiresAt: '2099-01-01T00:00:00Z' };
  const account = createAccount({ provider: 'gmail' as never, email: `private-${++sequence}@example.invalid`, tokens: credentials }); approveFixtureAccount(account.id, 'archive');
  const grant = issueAccessGrant({ label: 'synthetic consented smoke', accountIds: [account.id], capabilities: ['read', 'sync'] });
  const oauth = new GmailOAuth({ clientId: 'synthetic', clientSecret: 'synthetic', redirectUri: 'http://localhost/cb', scopes: ['https://www.googleapis.com/auth/gmail.readonly'] });
  oauth.setCredentials(credentials); oauth.getClient().transporter.request = scriptedTransport(100, 0, '', join(root, `calls-${sequence}`)).gmail as never;
  const client = { accountId: account.id, provider: 'gmail' as const, backend: 'gmail-api' as const, email: account.email, gmail: new GmailClient(oauth) };
  vi.mocked(getProviderClientForAccount).mockResolvedValue(client as never);
  const input = { accountId: account.id, consentReference: 'synthetic-owner-approved', receipt: join(root, `receipt-${sequence}.json`), maxMessages: 1 };
  const run = (request = input) => withAccessToken(grant.token, () => withAccount(account.id, () => providerSmoke(request)));
  return { account, grant, input, run, client };
}
describe('optional consented provider smoke with synthetic transport', () => {
  it('requires explicit consent and a dedicated read-only grant before creating a receipt or connecting', async () => {
    const f = fixture();
    await expect(f.run({ ...f.input, consentReference: '' })).rejects.toThrow();
    const powerful = issueAccessGrant({ label: 'too broad', accountIds: [f.account.id], capabilities: ['read', 'sync', 'write'] });
    await expect(withAccessToken(powerful.token, () => withAccount(f.account.id, () => providerSmoke(f.input)))).rejects.toThrow('Access denied');
    expect(existsSync(f.input.receipt)).toBe(false); expect(getProviderClientForAccount).not.toHaveBeenCalled();
  });
  it('bounds the real native collection turn, writes a private content-free receipt and never overwrites it', async () => {
    const f = fixture(); const result = await f.run();
    expect(result).toMatchObject({ kind: 'consented-live-provider-smoke', outcome: 'incomplete', messagesAdded: 1, messagesProcessed: 1,
      providerWriteObservation: 'not-traced', lossOrSoakVerified: false, syntheticReplayEvidence: false });
    expect(statSync(f.input.receipt).mode & 0o777).toBe(0o600);
    const bytes = readFileSync(f.input.receipt, 'utf8'); expect(JSON.parse(bytes)).toEqual(result);
    for (const secret of [f.account.email, f.grant.token, 'Deterministic café body', 'sender@example.invalid']) expect(bytes).not.toContain(secret);
    const calls = vi.mocked(getProviderClientForAccount).mock.calls.length;
    await expect(f.run()).rejects.toThrow(); expect(readFileSync(f.input.receipt, 'utf8')).toBe(bytes);
    expect(getProviderClientForAccount).toHaveBeenCalledTimes(calls);
  });
  it('records sanitized failure without turning a revoked in-flight grant into successful live evidence', async () => {
    const f = fixture(); vi.mocked(getProviderClientForAccount).mockImplementation(async () => { revokeAccessGrant(f.grant.grant.id); return f.client as never; });
    await expect(f.run()).rejects.toThrow('Access denied');
    expect(JSON.parse(readFileSync(f.input.receipt, 'utf8'))).toMatchObject({ outcome: 'failed' });
    const g = fixture(); vi.mocked(getProviderClientForAccount).mockRejectedValue(new Error('CANARY private upstream response'));
    await expect(g.run()).rejects.toThrow('Operation failed');
    expect(readFileSync(g.input.receipt, 'utf8')).not.toContain('CANARY');
    expect(JSON.parse(readFileSync(g.input.receipt, 'utf8'))).toMatchObject({ outcome: 'failed', diagnostic: 'Operation failed' });
  });
  it('records a caught-up observation without upgrading it to soak or write-trace evidence', async () => {
    const f = fixture(); const result = await f.run({ ...f.input, maxMessages: 100 });
    expect(result).toMatchObject({ outcome: 'caught-up-at-observation', messagesAdded: 60,
      coverage: { state: 'complete' }, providerWriteObservation: 'not-traced', lossOrSoakVerified: false });
    expect(JSON.parse(readFileSync(f.input.receipt, 'utf8'))).toEqual(result);
  }, 40000); // Native collection permits a 30-second turn and fsyncs 60 fixture originals.
});
