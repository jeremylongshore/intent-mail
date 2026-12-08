/** Authorized send routing; transports and OAuth are synthetic, so no mail is delivered. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { simpleParser } from 'mailparser';
import { accessFixture } from '../../../tests/helpers/access.js';
import { issueAccessGrant, withAccessToken } from '../../security/access.js';
import { mailSendTool } from './mail-send.js';
const fake = vi.hoisted(() => ({
  provider: 'gmail', expired: false,
  sendGmail: vi.fn(), sendOutlook: vi.fn(), refresh: vi.fn(), update: vi.fn(), credentials: vi.fn(),
}));
let db: ReturnType<typeof accessFixture>;
vi.mock('../../storage/database.js', () => ({ getDatabase: () => db }));
vi.mock('../../storage/services/account-storage.js', () => ({
  getAccountById: async (id: number) => ({ id, isActive: true, provider: fake.provider, email: 'sender@example.invalid', tokens: { accessToken: 'synthetic', refreshToken: 'synthetic-refresh', expiresAt: '2099-01-01T00:00:00Z' } }),
  updateTokens: fake.update,
}));
vi.mock('../../connectors/gmail/oauth.js', () => ({
  getGmailOAuthConfigFromEnv: () => ({}),
  createGmailOAuth: () => ({ setCredentials: fake.credentials, isTokenExpired: () => fake.expired, refreshAccessToken: fake.refresh }),
}));
vi.mock('../../connectors/outlook/oauth.js', () => ({
  getOutlookOAuthConfigFromEnv: () => ({}),
  createOutlookOAuth: () => ({ setCredentials: fake.credentials, isTokenExpired: () => fake.expired, refreshAccessToken: fake.refresh }),
}));
vi.mock('../../connectors/gmail/client.js', () => ({ createGmailClient: () => ({ sendMessage: fake.sendGmail }) }));
vi.mock('../../connectors/outlook/client.js', () => ({ createOutlookClient: () => ({ sendMessage: fake.sendOutlook }) }));
let token: string;
beforeAll(() => { db = accessFixture(); token = issueAccessGrant({ label: 'send fixture', accountIds: [1], capabilities: ['read', 'send'] }).token; });
afterAll(() => db.close());
beforeEach(() => {
  vi.clearAllMocks(); fake.provider = 'gmail'; fake.expired = false;
  fake.sendGmail.mockResolvedValue({ id: 'synthetic-sent-id', threadId: 'synthetic-thread' });
  fake.sendOutlook.mockResolvedValue(undefined);
  fake.refresh.mockResolvedValue({ accessToken: 'synthetic-refreshed', refreshToken: 'synthetic-refresh', expiresAt: '2099-01-01T00:00:00Z' });
});
const base = { to: [{ address: 'recipient@example.invalid', name: 'Fixture' }], subject: 'Synthetic subject' };
async function send(input: Record<string, unknown>) {
  return JSON.parse((await withAccessToken(token, () => mailSendTool.handler({ ...base, ...input }))).content[0].text);
}
describe('authorized send contract', () => {
  for (const attachments of [false, true]) for (const variant of ['text', 'html', 'both']) {
    it(`composes parseable Gmail ${variant} MIME with attachments=${attachments}`, async () => {
      const result = await send({
        ...(variant !== 'html' ? { bodyText: 'Synthetic text body' } : {}),
        ...(variant !== 'text' ? { bodyHtml: '<p>Synthetic HTML body</p>' } : {}),
        cc: [{ address: 'copy@example.invalid' }], bcc: [{ address: 'blind@example.invalid' }],
        inReplyTo: '<synthetic-parent@example.invalid>', references: '<synthetic-root@example.invalid>',
        ...(attachments ? { attachments: [{ filename: 'fixture.txt', mimeType: 'text/plain', content: Buffer.from('synthetic attachment').toString('base64'), contentId: 'fixture-cid' }] } : {}),
      });
      expect(result).toMatchObject({ success: true, accountId: 1, messageId: 'synthetic-sent-id' });
      expect(fake.sendGmail).toHaveBeenCalledTimes(1); expect(fake.sendOutlook).not.toHaveBeenCalled();
      const parsed = await simpleParser(Buffer.from(fake.sendGmail.mock.calls[0][0], 'base64url'));
      expect(parsed.from?.value[0].address).toBe('sender@example.invalid');
      expect(parsed.subject).toBe('Synthetic subject'); expect(parsed.inReplyTo).toBe('<synthetic-parent@example.invalid>');
      if (variant !== 'html') expect(parsed.text).toContain('Synthetic text body');
      if (variant !== 'text') expect(parsed.html).toContain('Synthetic HTML body');
      expect(parsed.attachments).toHaveLength(attachments ? 1 : 0);
      if (attachments) expect(parsed.attachments[0].content.toString()).toBe('synthetic attachment');
    });
  }
  it('routes Outlook recipients, body and attachments through the selected account', async () => {
    fake.provider = 'outlook'; fake.expired = true;
    const result = await send({ bodyHtml: '<p>Synthetic</p>', cc: [{ address: 'copy@example.invalid' }], bcc: [{ address: 'blind@example.invalid' }], attachments: [{ filename: 'fixture.txt', mimeType: 'text/plain', content: 'Zml4dHVyZQ==' }] });
    expect(result.success).toBe(true); expect(fake.sendGmail).not.toHaveBeenCalled();
    expect(fake.sendOutlook).toHaveBeenCalledWith(expect.objectContaining({ subject: 'Synthetic subject', body: { contentType: 'HTML', content: '<p>Synthetic</p>' }, attachments: [expect.objectContaining({ contentBytes: 'Zml4dHVyZQ==' })] }));
    expect(fake.update).toHaveBeenCalledWith(expect.objectContaining({ accountId: 1 }));
  });
  it('refreshes Gmail and reports a provider failure without retrying submission', async () => {
    fake.expired = true; fake.sendGmail.mockRejectedValueOnce(new Error('synthetic submission failure'));
    const result = await send({ bodyText: 'Synthetic' });
    expect(result.success).toBe(false); expect(fake.refresh).toHaveBeenCalledOnce(); expect(fake.sendGmail).toHaveBeenCalledOnce();
  });
  it('denies read-only and foreign-account sends before touching OAuth or transports', async () => {
    const read = issueAccessGrant({ label: 'read fixture', accountIds: [1] });
    await expect(withAccessToken(read.token, () => mailSendTool.handler({ ...base, bodyText: 'Synthetic' }))).rejects.toThrow('Access denied');
    await expect(send({ accountId: 2, bodyText: 'Synthetic' })).rejects.toThrow('Access denied');
    expect(fake.credentials).not.toHaveBeenCalled(); expect(fake.sendGmail).not.toHaveBeenCalled(); expect(fake.sendOutlook).not.toHaveBeenCalled();
  });
});
