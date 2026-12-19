/**
 * Tests for the Outlook Graph client: URL building (no double-prefix on
 * absolute @odata links), empty-body tolerance, flag/importance/folder
 * methods, and the 401 -> refresh -> retry path.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OutlookClient, resolveWellKnownFolder } from './client.js';
import { OutlookOAuth } from './oauth.js';
import { DEFAULT_RETRY_POLICY } from '../shared/retry.js';

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';

function makeOAuth(): OutlookOAuth {
  const oauth = new OutlookOAuth({
    clientId: 'cid',
    clientSecret: 'secret',
    redirectUri: 'http://localhost/cb',
    tenantId: 'common',
  });
  oauth.setCredentials({
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  return oauth;
}

/** Build a fetch-Response stub. */
function resp(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  const h = new Headers(headers);
  const text = body === undefined ? '' : JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: h,
    text: async () => text,
  } as unknown as Response;
}

describe('resolveWellKnownFolder', () => {
  it('maps friendly aliases to Graph well-known names', () => {
    expect(resolveWellKnownFolder('archive')).toBe('archive');
    expect(resolveWellKnownFolder('Trash')).toBe('deleteditems');
    expect(resolveWellKnownFolder('spam')).toBe('junkemail');
    expect(resolveWellKnownFolder('Sent')).toBe('sentitems');
  });

  it('passes through concrete folder ids unchanged', () => {
    const id = 'AAMkAGI2THE-LONG-FOLDER-ID==';
    expect(resolveWellKnownFolder(id)).toBe(id);
  });
});

describe('OutlookClient request URL building', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('prefixes relative endpoints with the Graph base', async () => {
    fetchMock.mockResolvedValueOnce(resp(200, { value: [] }));
    const client = new OutlookClient(makeOAuth());
    await client.listMessages({ maxResults: 10 });
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url.startsWith(`${GRAPH_BASE}/me/messages?`)).toBe(true);
  });

  it('does NOT double-prefix an absolute @odata.nextLink page token', async () => {
    const nextLink = `${GRAPH_BASE}/me/messages?$skiptoken=ABC123`;
    fetchMock.mockResolvedValueOnce(resp(200, { value: [] }));
    const client = new OutlookClient(makeOAuth());
    await client.listMessages({ pageToken: nextLink });
    expect(fetchMock.mock.calls[0][0]).toBe(nextLink);
  });

  it('does NOT double-prefix an absolute @odata.deltaLink', async () => {
    const deltaLink = `${GRAPH_BASE}/me/mailFolders/f1/messages/delta?$deltatoken=XYZ`;
    fetchMock.mockResolvedValueOnce(resp(200, { value: [] }));
    const client = new OutlookClient(makeOAuth());
    await client.getDelta('f1', deltaLink);
    expect(fetchMock.mock.calls[0][0]).toBe(deltaLink);
  });
});

describe('OutlookClient empty-body tolerance', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('deleteMessage tolerates a 204 No Content', async () => {
    fetchMock.mockResolvedValueOnce(resp(204, undefined));
    const client = new OutlookClient(makeOAuth());
    await expect(client.deleteMessage('msg-1')).resolves.toBeUndefined();
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'DELETE' });
  });

  it('sendMessage tolerates a 202 Accepted', async () => {
    fetchMock.mockResolvedValueOnce(resp(202, undefined));
    const client = new OutlookClient(makeOAuth());
    await expect(
      client.sendMessage({
        subject: 'hi',
        body: { contentType: 'Text', content: 'x' },
        toRecipients: [{ emailAddress: { address: 'a@b.com' } }],
      })
    ).resolves.toBeUndefined();
  });

  it('binds a submission to a unique property and reconciles only an unambiguous Sent match',async()=>{
    const receipt='0ac619fd-67a7-4594-839c-8e62dc780479';
    const client=new OutlookClient(makeOAuth());
    fetchMock.mockResolvedValueOnce(resp(202,undefined));
    await client.sendMessage({subject:'fixture',body:{contentType:'Text',content:'fixture'},toRecipients:[]},receipt);
    const payload=JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(payload.saveToSentItems).toBe(true);
    const property=payload.message.singleValueExtendedProperties[0];
    expect(property.value).toBe(receipt);
    fetchMock.mockResolvedValueOnce(resp(200,{value:[{id:'unique-copy'}]}));
    expect(await client.findSentSubmission(receipt)).toBe('unique-copy');
    const url=new URL(String(fetchMock.mock.calls[1][0]));
    expect(url.pathname).toBe('/v1.0/me/mailFolders/sentitems/messages');
    expect(url.searchParams.get('$filter')).toContain(property.id);
    expect(url.searchParams.get('$filter')).toContain(receipt);
    fetchMock.mockResolvedValueOnce(resp(200,{value:[{id:'one'},{id:'two'}]}));
    expect(await client.findSentSubmission(receipt)).toBeUndefined();
  });

  it('does not replay a send after an ambiguous transient failure', async () => {
    fetchMock.mockResolvedValue(resp(503, { error: { code: 'Unavailable' } }));
    const client = new OutlookClient(makeOAuth(), { retryPolicy: { ...DEFAULT_RETRY_POLICY, baseDelayMs: 0, maxDelayMs: 0 } });
    await expect(client.sendMessage({ subject: 'synthetic', body: { contentType: 'Text', content: 'fixture' },
      toRecipients: [{ emailAddress: { address: 'fixture@example.invalid' } }] })).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockClear(); fetchMock.mockRejectedValue(new TypeError('synthetic socket closed'));
    await expect(client.moveMessage('message', 'archive')).rejects.toThrow('synthetic socket closed');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('aborts the actual Graph fetch signal when its bounded dispatch budget expires', async () => {
    let observed: AbortSignal | undefined;
    fetchMock.mockImplementation((_url, init: RequestInit) => {
      observed = init.signal!;
      return new Promise((_resolve, reject) => observed!.addEventListener('abort', () => reject(observed!.reason), { once: true }));
    });
    const client = new OutlookClient(makeOAuth(), { retryPolicy: { ...DEFAULT_RETRY_POLICY, maxElapsedMs: 10 } });
    await expect(client.listMessages({})).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(observed?.aborted).toBe(true); expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retains the final read throttle deadline after exhausting local retries', async () => {
    fetchMock.mockResolvedValue(resp(429, { error: { code: 'Throttled' } }, { 'retry-after': '120' }));
    const before = Date.now();
    const client = new OutlookClient(makeOAuth(), { retryPolicy: { ...DEFAULT_RETRY_POLICY, maxRetries: 0 } });
    let failure: unknown;
    try { await client.listMessages({}); } catch (error) { failure = error; }
    expect(failure).toMatchObject({ status: 429, retryAt: expect.any(Number) });
    expect((failure as { retryAt: number }).retryAt).toBeGreaterThanOrEqual(before + 120000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('Outlook ID translation response validation', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('rejects malformed batches and IDs before SQLite can coerce their types', async () => {
    const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher); const client = new OutlookClient(makeOAuth());
    for (const value of [null, {}, [null], [{ sourceId: 7, targetId: 'one' }], [{ sourceId: 'old', targetId: 7 }],
      [{ sourceId: 'old', targetId: {} }], [{ sourceId: 'old', targetId: '' }], [{ sourceId: 'old', targetId: 'x'.repeat(2049) }],
      [{ sourceId: 'old', targetId: 'one' }, { sourceId: 'extra', targetId: 'two' }]]) {
      fetcher.mockResolvedValueOnce(resp(200, { value }));
      await expect(client.translateIds(['old'])).rejects.toMatchObject({ code: 'GRAPH_SYNC_INCOMPLETE' });
    }
    fetcher.mockResolvedValueOnce(resp(200, { value: [{ sourceId: 'old', targetId: 'one' }] }));
    expect(await client.translateIds(['old'])).toEqual([{ sourceId: 'old', targetId: 'one' }]);
  });
});

describe('OutlookClient flag / importance / folders', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('setFlag PATCHes flagStatus=flagged', async () => {
    fetchMock.mockResolvedValueOnce(resp(200, { id: 'm1', flag: { flagStatus: 'flagged' } }));
    const client = new OutlookClient(makeOAuth());
    await client.setFlag('m1');
    const [, init] = fetchMock.mock.calls[0];
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body)).toEqual({ flag: { flagStatus: 'flagged' } });
  });

  it('clearFlag PATCHes flagStatus=notFlagged', async () => {
    fetchMock.mockResolvedValueOnce(resp(200, { id: 'm1' }));
    const client = new OutlookClient(makeOAuth());
    await client.clearFlag('m1');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      flag: { flagStatus: 'notFlagged' },
    });
  });

  it('setImportance PATCHes importance', async () => {
    fetchMock.mockResolvedValueOnce(resp(200, { id: 'm1', importance: 'high' }));
    const client = new OutlookClient(makeOAuth());
    await client.setImportance('m1', 'high');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ importance: 'high' });
  });

  it('archiveMessage POSTs a move to the archive folder', async () => {
    fetchMock.mockResolvedValueOnce(resp(201, { id: 'm1' }));
    const client = new OutlookClient(makeOAuth());
    await client.archiveMessage('m1');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${GRAPH_BASE}/me/messages/m1/move`);
    expect(JSON.parse(init.body)).toEqual({ destinationId: 'archive' });
  });

  it('creates, updates and deletes provider drafts without using the send endpoint', async () => {
    const draft = { subject: 'café', body: { contentType: 'Text' as const, content: 'synthetic body' },
      toRecipients: [{ emailAddress: { address: 'recipient@example.invalid' } }] };
    fetchMock.mockResolvedValueOnce(resp(201, { id: 'draft-1', isDraft: true }));
    fetchMock.mockResolvedValueOnce(resp(200, { isDraft: true, '@odata.etag': 'W/"one"' }));
    fetchMock.mockResolvedValueOnce(resp(200, { id: 'draft-1', isDraft: true }));
    fetchMock.mockResolvedValueOnce(resp(200, { isDraft: true, '@odata.etag': 'W/"two"' }));
    fetchMock.mockResolvedValueOnce(resp(204, undefined));
    const client = new OutlookClient(makeOAuth());
    expect((await client.createDraftMessage(draft)).isDraft).toBe(true);
    expect((await client.updateDraftMessage('draft/1', draft)).id).toBe('draft-1');
    await client.deleteDraftMessage('draft/1');
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init.method])).toEqual([
      [`${GRAPH_BASE}/me/messages`, 'POST'],
      [`${GRAPH_BASE}/me/messages/draft%2F1?$select=isDraft`, undefined],
      [`${GRAPH_BASE}/me/messages/draft%2F1`, 'PATCH'],
      [`${GRAPH_BASE}/me/messages/draft%2F1?$select=isDraft`, undefined],
      [`${GRAPH_BASE}/me/messages/draft%2F1`, 'DELETE'],
    ]);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual(draft);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/sendMail'))).toBe(false);
  });

  it('refuses to delete a non-draft and does not retry a failed version precondition', async () => {
    const client = new OutlookClient(makeOAuth());
    fetchMock.mockResolvedValueOnce(resp(200, { isDraft: false, '@odata.etag': '"one"' }));
    await expect(client.deleteDraftMessage('ordinary-message')).rejects.toThrow('draft is required');
    fetchMock.mockResolvedValueOnce(resp(200, { isDraft: true, '@odata.etag': '"one"' }));
    fetchMock.mockResolvedValueOnce(resp(412, { error: { code: 'ErrorIrresolvableConflict' } }));
    await expect(client.deleteDraftMessage('edited')).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2][1].headers['If-Match']).toBe('"one"');
  });

  it('rejects a MIME snapshot when the draft changes during retrieval', async () => {
    const client = new OutlookClient(makeOAuth());
    fetchMock.mockResolvedValueOnce(resp(200, { isDraft: true, '@odata.etag': '"one"' }))
      .mockResolvedValueOnce(resp(200, { conversationId: 'thread' }))
      .mockResolvedValueOnce(new Response('Subject: synthetic\r\n\r\nbody'))
      .mockResolvedValueOnce(resp(200, { isDraft: true, '@odata.etag': '"two"' }));
    await expect(client.getDraftSnapshot('draft')).rejects.toThrow('revision changed');
    expect(fetchMock.mock.calls[2][0]).toBe(GRAPH_BASE + '/me/messages/draft/$value');
  });

  it('rejects an external edit between review and mutation without issuing PATCH or DELETE', async () => {
    const client = new OutlookClient(makeOAuth());
    fetchMock.mockResolvedValueOnce(resp(200, { isDraft: true, '@odata.etag': '"reviewed"' }));
    const reviewed = await client.getDraftRevision('draft');
    fetchMock.mockResolvedValue(resp(200, { isDraft: true, '@odata.etag': '"external-edit"' }));
    await expect(client.deleteDraftMessage('draft', reviewed)).rejects.toThrow('revision changed');
    await expect(client.updateDraftMessage('draft', { subject: 'change', body: { contentType: 'Text', content: 'x' },
      toRecipients: [] }, reviewed)).rejects.toThrow('revision changed');
    expect(fetchMock.mock.calls.every(([, init]) => init.method === undefined)).toBe(true);
  });

  it('creates an in-thread reply draft with MIME and never sends it', async () => {
    fetchMock.mockResolvedValueOnce(resp(201, { id: 'reply-draft', isDraft: true }));
    const client = new OutlookClient(makeOAuth());
    const mime = Buffer.from('From: owner@example.invalid\r\nTo: sender@example.invalid\r\nSubject: Re: fixture\r\n\r\nSynthetic reply').toString('base64');
    expect((await client.createReplyDraftMessage('parent/id', mime)).id).toBe('reply-draft');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${GRAPH_BASE}/me/messages/parent%2Fid/createReply`);
    expect(init.method).toBe('POST'); expect(init.headers['Content-Type']).toBe('text/plain');
    expect(init.body).toBe(mime);
    expect(fetchMock.mock.calls.some(([requestUrl]) => String(requestUrl).includes('/sendMail'))).toBe(false);
  });

  it('rejects malformed provider draft IDs before issuing a request', async () => {
    const client = new OutlookClient(makeOAuth());
    await expect(client.updateDraftMessage('', { subject: 'x', body: { contentType: 'Text', content: 'x' }, toRecipients: [] })).rejects.toThrow('Invalid draft ID');
    await expect(client.deleteDraftMessage('x'.repeat(2049))).rejects.toThrow('Invalid draft ID');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('listFolders returns the value array', async () => {
    fetchMock.mockResolvedValueOnce(
      resp(200, { value: [{ id: 'f1', displayName: 'Inbox' }] })
    );
    const client = new OutlookClient(makeOAuth());
    const folders = await client.listFolders();
    expect(folders).toEqual([{ id: 'f1', displayName: 'Inbox' }]);
  });
});

describe('OutlookClient 401 -> refresh -> retry', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('refreshes the token on 401 and retries once, persisting new tokens', async () => {
    const oauth = makeOAuth();
    const refreshed = {
      accessToken: 'access-2',
      refreshToken: 'refresh-2',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    };
    const refreshSpy = vi
      .spyOn(oauth, 'refreshAccessToken')
      .mockResolvedValue(refreshed);

    // First call 401, second call (after refresh) 200.
    fetchMock
      .mockResolvedValueOnce(resp(401, { error: 'unauth' }))
      .mockResolvedValueOnce(resp(200, { id: 'm1' }));

    const onTokensRefreshed = vi.fn();
    const client = new OutlookClient(oauth, { onTokensRefreshed });

    const msg = await client.getMessage('m1');

    expect(refreshSpy).toHaveBeenCalledWith('refresh-1');
    expect(onTokensRefreshed).toHaveBeenCalledWith(refreshed);
    expect(msg).toMatchObject({ id: 'm1' });
    // Second fetch must carry the refreshed access token.
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe('Bearer access-2');
  });
});
