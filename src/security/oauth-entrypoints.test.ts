/** Exercise every public provider route through real consent, storage and refresh coordination. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
const root = mkdtempSync(join(tmpdir(), 'intentmail-oauth-entrypoints-'));
const mask = process.umask(); process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
process.env.INTENTMAIL_MASTER_KEY_FILE = join(root, 'master.key');
writeFileSync(process.env.INTENTMAIL_MASTER_KEY_FILE, randomBytes(32).toString('hex'), { mode: 0o600 });
const { initDatabase, closeDatabase, getDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { initSyncMetricsTable } = await import('../storage/services/sync-metrics.js');
const { createAccount, getAccountById, updateTokens } = await import('../storage/services/account-storage.js');
const { upsertEmail } = await import('../storage/services/email-storage.js');
const { createAttachment } = await import('../storage/services/attachment-storage.js');
const { approveFixtureAccount } = await import('../../tests/helpers/account-permissions.js');
const { consentScopes } = await import('./oauth-consent.js');
const { issueAccessGrant, revokeAccessGrant, withAccessToken } = await import('./access.js');
const { GmailOAuth } = await import('../connectors/gmail/oauth.js');
const { OutlookOAuth } = await import('../connectors/outlook/oauth.js');
const { GmailClient } = await import('../connectors/gmail/client.js');
const { OutlookClient } = await import('../connectors/outlook/client.js');
const { GmailSync } = await import('../connectors/gmail/sync.js');
const { OutlookSync } = await import('../connectors/outlook/sync.js');
const { allTools } = await import('../mcp/registry.js');
const effects = { gmailSend: vi.fn(), graphSend: vi.fn(), get: vi.fn(), attachment: vi.fn(), list: vi.fn(), sync: vi.fn(), watch: vi.fn(), stop: vi.fn() };
const refresh = vi.fn();
let sequence = 0;
function oldTokens() { return { accessToken: 'synthetic-old', refreshToken: 'synthetic-old-refresh', expiresAt: new Date(0).toISOString() }; }
function fixture(provider: 'gmail' | 'outlook', profile: 'archive' | 'full' = 'full') {
  const account = createAccount({ provider: provider as never, email: `fixture-${++sequence}@example.invalid`, tokens: oldTokens() });
  approveFixtureAccount(account.id, profile);
  const email = upsertEmail({ accountId: account.id, providerMessageId: 'synthetic-message', from: { address: 'sender@example.invalid' },
    to: [], subject: 'synthetic subject', date: new Date().toISOString(), hasAttachments: true });
  createAttachment({ emailId: email.id!, providerAttachmentId: 'synthetic-attachment', filename: 'fixture.txt', mimeType: 'text/plain', sizeBytes: 7 });
  const grant = issueAccessGrant({ label: 'provider route fixture', accountIds: [account.id], capabilities: ['read', 'sync', 'send'] });
  return { account, email, grant };
}
async function call(name: string, args: unknown, token: string) {
  const invoke = async (input:unknown) => JSON.parse((await withAccessToken(token, () => allTools.find(tool => tool.definition.name === name)!.handler(input))).content[0].text);
  const review = await invoke(args);
  return name === 'mail_send' && review.state === 'review' ? invoke({...args as object,approvalId:review.approvalId}) : review;
}
beforeAll(async () => {
  for (const name of ['GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET', 'OUTLOOK_CLIENT_ID', 'OUTLOOK_CLIENT_SECRET']) vi.stubEnv(name, 'synthetic');
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Unexpected fixture network'); }));
  await initDatabase(); runMigrations(); initSyncMetricsTable();
  vi.spyOn(GmailOAuth.prototype, 'refreshAccessToken').mockImplementation(async () => refresh('gmail'));
  vi.spyOn(OutlookOAuth.prototype, 'refreshAccessToken').mockImplementation(async () => refresh('outlook'));
  vi.spyOn(GmailClient.prototype, 'sendMessage').mockImplementation(effects.gmailSend);
  vi.spyOn(OutlookClient.prototype, 'sendMessage').mockImplementation(effects.graphSend);
  vi.spyOn(GmailClient.prototype, 'getMessage').mockImplementation(effects.get);
  vi.spyOn(GmailClient.prototype, 'getAttachment').mockImplementation(effects.attachment);
  vi.spyOn(OutlookClient.prototype, 'getAttachment').mockImplementation(effects.attachment);
  vi.spyOn(OutlookClient.prototype, 'listAttachments').mockImplementation(effects.list);
  vi.spyOn(GmailSync.prototype as unknown as { runPages: InstanceType<typeof GmailSync>['run'] }, 'runPages').mockImplementation(effects.sync);
  vi.spyOn(OutlookSync.prototype as unknown as { runPages: InstanceType<typeof OutlookSync>['run'] }, 'runPages').mockImplementation(effects.sync);
  vi.spyOn(GmailClient.prototype, 'watch').mockImplementation(effects.watch);
  vi.spyOn(GmailClient.prototype, 'stopWatch').mockImplementation(effects.stop);
});
beforeEach(() => {
  for (const effect of Object.values(effects)) effect.mockReset(); refresh.mockReset();
  refresh.mockImplementation(async (provider: 'gmail' | 'outlook') => {
    await new Promise(resolve => setTimeout(resolve, 100));
    return { accessToken: 'synthetic-new', refreshToken: 'synthetic-rotated', expiresAt: new Date(Date.now() + 3600000).toISOString(), grantedScopes: consentScopes(provider, 'full') };
  });
  effects.gmailSend.mockResolvedValue({ id: 'synthetic-sent', threadId: 'synthetic-thread' }); effects.graphSend.mockResolvedValue(undefined);
  effects.get.mockResolvedValue({ id: 'synthetic-message', payload: { parts: [{ filename: 'fixture.txt', mimeType: 'text/plain', body: { attachmentId: 'synthetic-attachment', size: 7 } }] } });
  effects.attachment.mockResolvedValue({ data: Buffer.from('fixture').toString('base64'), size: 7 });
  effects.list.mockResolvedValue([{ id: 'synthetic-attachment', name: 'fixture.txt', contentType: 'text/plain', size: 7 }]);
  effects.sync.mockResolvedValue({ syncType: 'initial', caughtUp: true, phase: 'ready', messagesProcessed: 0, messagesAdded: 0, messagesDeleted: 0, labelsChanged: 0, newHistoryId: '100', deltaLink: 'https://graph.microsoft.com/v1.0/synthetic', syncedAt: new Date().toISOString() });
  effects.watch.mockResolvedValue({ historyId: '100', expiration: String(Date.now() + 3600000) }); effects.stop.mockResolvedValue(undefined);
});
afterAll(() => { closeDatabase(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });
describe('public OAuth refresh entrypoints', () => {
  for (const provider of ['gmail', 'outlook'] as const) {
    it(`shares one ${provider} refresh across sync, send and attachment handlers`, async () => {
      const f = fixture(provider);
      const requests: Array<[string, Record<string, unknown>]> = [
        ['mail_sync', { accountId: f.account.id }],
        ['mail_send', { accountId: f.account.id, to: [{ address: 'recipient@example.invalid' }], subject: 'synthetic', bodyText: 'synthetic' }],
        ['mail_list_attachments', { emailId: f.email.id }],
        ['mail_get_attachment', { emailId: f.email.id, attachmentId: 'synthetic-attachment' }],
      ];
      if (provider === 'gmail') requests.push(['mail_watch_start', { accountId: f.account.id, topicName: 'projects/synthetic/topics/mail' }]);
      const results = await Promise.all(requests.map(([name, args]) => call(name, args, f.grant.token)));
      expect(results.map(result => result.success)).toEqual(requests.map(() => true));
      expect(refresh).toHaveBeenCalledExactlyOnceWith(provider);
      expect(getAccountById(f.account.id, true)?.tokens?.refreshToken).toBe('synthetic-rotated');
      expect(effects.sync).toHaveBeenCalledOnce(); expect(effects.attachment).toHaveBeenCalledOnce();
      expect(provider === 'gmail' ? effects.gmailSend : effects.graphSend).toHaveBeenCalledOnce();
      if (provider === 'gmail') {
        expect(effects.watch).toHaveBeenCalledOnce(); updateTokens({ accountId: f.account.id, tokens: oldTokens() });
        expect((await call('mail_watch_stop', { accountId: f.account.id }, f.grant.token)).success).toBe(true);
        expect(refresh).toHaveBeenCalledTimes(2); expect(effects.stop).toHaveBeenCalledOnce();
      }
    });
    it(`denies ${provider} send consent before refreshing or submitting with an archive profile`, async () => {
      const f = fixture(provider, 'archive');
      const result = await call('mail_send', { accountId: f.account.id, to: [{ address: 'recipient@example.invalid' }], subject: 'synthetic', bodyText: 'synthetic' }, f.grant.token);
      expect(result.success).toBe(false); expect(refresh).not.toHaveBeenCalled();
      expect(effects.gmailSend).not.toHaveBeenCalled(); expect(effects.graphSend).not.toHaveBeenCalled();
    });
  }
  it('denies all uncached Gmail provider routes when existing consent is unverified', async () => {
    const f = fixture('gmail'); getDatabase().prepare('DELETE FROM account_consent WHERE account_id=?').run(f.account.id);
    getDatabase().prepare('UPDATE accounts SET push_enabled=1 WHERE id=?').run(f.account.id);
    for (const [name, args] of [
      ['mail_sync', { accountId: f.account.id }], ['mail_send', { accountId: f.account.id, to: [{ address: 'recipient@example.invalid' }], subject: 'synthetic', bodyText: 'synthetic' }],
      ['mail_list_attachments', { emailId: f.email.id }], ['mail_get_attachment', { emailId: f.email.id, attachmentId: 'synthetic-attachment' }],
      ['mail_watch_start', { accountId: f.account.id, topicName: 'projects/synthetic/topics/mail' }], ['mail_watch_stop', { accountId: f.account.id }],
    ] as const) expect((await call(name, args, f.grant.token)).success).toBe(false);
    expect(refresh).not.toHaveBeenCalled(); for (const effect of Object.values(effects)) expect(effect).not.toHaveBeenCalled();
  });
  it('rejects a send when its grant is revoked during shared token refresh', async () => {
    const f = fixture('gmail');
    refresh.mockImplementationOnce(async () => { revokeAccessGrant(f.grant.grant.id); return { ...oldTokens(), accessToken: 'must-not-persist', expiresAt: new Date(Date.now() + 3600000).toISOString() }; });
    await expect(call('mail_send', { accountId: f.account.id, to: [{ address: 'recipient@example.invalid' }], subject: 'synthetic', bodyText: 'synthetic' }, f.grant.token)).rejects.toThrow('Access denied');
    expect(effects.gmailSend).not.toHaveBeenCalled(); expect(getAccountById(f.account.id, true)?.tokens?.accessToken).toBe('synthetic-old');
  });
});
