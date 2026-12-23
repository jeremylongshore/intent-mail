import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { accessFixture } from '../../tests/helpers/access.js';
import { issueAccessGrant, revokeAccessGrant, withAccessToken, withAccount } from './access.js';
import { guardProviderRequest } from './provider-policy.js';
import { GmailOAuth } from '../connectors/gmail/oauth.js';
import { GmailClient } from '../connectors/gmail/client.js';
import { OutlookOAuth } from '../connectors/outlook/oauth.js';
import { OutlookClient } from '../connectors/outlook/client.js';
let db: ReturnType<typeof accessFixture>;
vi.mock('../storage/database.js', () => ({ getDatabase: () => db, isDatabaseOpen: () => !!db }));
beforeAll(() => {
  db = accessFixture();
  db.exec(`CREATE TABLE account_consent(account_id INTEGER PRIMARY KEY,profile TEXT,scopes TEXT,status TEXT,revision INTEGER);
    INSERT INTO account_consent VALUES(1,'full','["synthetic-scope"]','active',1);`);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
afterAll(() => db.close());
const grant = (capabilities: ('read' | 'write' | 'send' | 'sync' | 'draft')[]) => issueAccessGrant({ label: 'provider fixture', accountIds: [1], capabilities });
const scope = <T>(token: string, fn: () => Promise<T>) => withAccessToken(token, () => withAccount(1, fn));
const credentials = { accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', expiresAt: '2099-01-01T00:00:00Z' };
function outlook() {
  const oauth = new OutlookOAuth({ clientId: 'fixture', clientSecret: 'synthetic-secret', redirectUri: 'http://localhost/cb', tenantId: 'common' });
  oauth.setCredentials(credentials); return oauth;
}
function gmail() {
  const oauth = new GmailOAuth({ clientId: 'fixture', clientSecret: 'synthetic-secret', redirectUri: 'http://localhost/cb' });
  oauth.setCredentials(credentials); return oauth;
}
function response(status: number, body: unknown): Response {
  return { status, ok: status >= 200 && status < 300, headers: new Headers(), text: async () => body === undefined ? '' : JSON.stringify(body) } as Response;
}

describe('provider effect boundary', () => {
  it('separates send, write, sync and read, and denies unknown mutations or destinations', async () => {
    const credential = grant(['read']);
    await scope(credential.token, async () => {
      expect(() => guardProviderRequest('gmail', 'https://gmail.googleapis.com/gmail/v1/users/me/messages/id')).not.toThrow();
      for (const [provider, url, method] of [
        ['gmail', 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send', 'POST'],
        ['gmail', 'https://gmail.googleapis.com/gmail/v1/users/me/messages/id/trash', 'POST'],
        ['gmail', 'https://gmail.googleapis.com/gmail/v1/users/me/watch', 'POST'],
        ['outlook', 'https://graph.microsoft.com/v1.0/me/sendMail', 'POST'],
        ['outlook', 'https://graph.microsoft.com/v1.0/me/translateExchangeIds', 'POST'],
        ['outlook', 'https://graph.microsoft.com/v1.0/me/messages/id', 'DELETE'],
        ['outlook', 'https://evil.example.invalid/messages', 'GET'],
      ] as const) expect(() => guardProviderRequest(provider, url, method)).toThrow('Access denied');
    });
    await scope(grant(['read', 'sync']).token, async () => {
      expect(() => guardProviderRequest('outlook', 'https://graph.microsoft.com/v1.0/me/translateExchangeIds', 'POST')).not.toThrow();
      expect(() => guardProviderRequest('outlook', 'https://graph.microsoft.com/v1.0/me/sendMail', 'POST')).toThrow('Access denied');
      expect(() => guardProviderRequest('outlook', 'https://graph.microsoft.com/v1.0/me/messages/id', 'PATCH')).toThrow('Access denied');
    });
    const sender = grant(['read', 'send']);
    await scope(sender.token, async () => {
      expect(() => guardProviderRequest('outlook', 'https://graph.microsoft.com/v1.0/me/sendMail', 'POST')).not.toThrow();
      expect(() => guardProviderRequest('outlook', 'https://graph.microsoft.com/v1.0/$batch', 'POST')).toThrow('Access denied');
      expect(() => guardProviderRequest('outlook', 'https://graph.microsoft.com/v1.0/me/messages/id', 'PATCH')).toThrow('Access denied');
    });
  });
  it('allows scoped draft operations and keeps send and general mutations gated', async () => {
    const client = new OutlookClient(outlook());
    const fetch = vi.fn()
      .mockResolvedValueOnce(response(200, { isDraft: true, '@odata.etag': '"one"' }))
      .mockResolvedValueOnce(response(204, undefined));
    vi.stubGlobal('fetch', fetch);
    await scope(grant(['read', 'draft']).token, async () => {
      await client.deleteDraftMessage('fixture');
      await expect(client.setFlag('fixture')).rejects.toThrow('Access denied');
      const drafts = 'https://gmail.googleapis.com/gmail/v1/users/me/drafts';
      expect(() => guardProviderRequest('gmail', drafts, 'POST')).not.toThrow();
      expect(() => guardProviderRequest('gmail', drafts + '/fixture', 'PUT')).not.toThrow();
      expect(() => guardProviderRequest('gmail', drafts + '/send', 'POST')).toThrow('Access denied');
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('checks actual Outlook requests after an awaited refresh, before retrying a send', async () => {
    const credential = grant(['read', 'send']);
    const oauth = outlook();
    vi.spyOn(oauth, 'refreshAccessToken').mockImplementation(async () => {
      revokeAccessGrant(credential.grant.id); return credentials;
    });
    const fetch = vi.fn().mockResolvedValue(response(401, {})); vi.stubGlobal('fetch', fetch);
    const client = new OutlookClient(oauth);
    await expect(scope(credential.token, () => client.sendMessage({ subject: 'synthetic', body: { contentType: 'Text', content: 'fixture' }, toRecipients: [] }))).rejects.toThrow('Access denied');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('allows an authorized Outlook write and prevents read-only direct client writes', async () => {
    const fetch = vi.fn().mockResolvedValue(response(200, { id: 'synthetic' })); vi.stubGlobal('fetch', fetch);
    const client = new OutlookClient(outlook());
    await expect(scope(grant(['read']).token, () => client.setFlag('synthetic'))).rejects.toThrow('Access denied');
    expect(fetch).not.toHaveBeenCalled();
    await scope(grant(['read', 'write']).token, () => client.setFlag('synthetic'));
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('checks the Gmail transport and revalidates at the dispatch adapter', async () => {
    const credential = grant(['read', 'send']);
    const oauth = gmail();
    const transport = vi.fn().mockResolvedValue({ data: { id: 'synthetic', labelIds: [] } });
    oauth.getClient().transporter.request = transport;
    const client = new GmailClient(oauth);
    await expect(scope(grant(['read']).token, () => client.sendMessage('synthetic-base64'))).rejects.toThrow('Access denied');
    expect(transport).not.toHaveBeenCalled();
    await scope(credential.token, () => client.sendMessage('synthetic-base64'));
    expect(transport).toHaveBeenCalledTimes(1);
    const options = transport.mock.calls[0][0];
    await expect(scope(credential.token, async () => {
      revokeAccessGrant(credential.grant.id);
      await options.adapter(options, transport);
    })).rejects.toThrow('Access denied');
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it('denies an actual Gaxios retry when the grant is revoked during backoff', async () => {
    const credential = grant(['read']);
    const oauth = gmail();
    new GmailClient(oauth);
    const adapter = vi.fn(async (config) => ({ status: 503, statusText: 'Synthetic unavailable', data: {}, headers: new Headers(), config }));
    await expect(scope(credential.token, () => oauth.getClient().transporter.request({
      url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/synthetic', method: 'GET',
      retry: true, retryConfig: { retry: 1, retryBackoff: async () => { revokeAccessGrant(credential.grant.id); } }, adapter,
    }))).rejects.toThrow('Access denied');
    expect(adapter).toHaveBeenCalledTimes(1);
  });
});
