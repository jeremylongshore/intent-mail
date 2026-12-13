import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { body, date, folders, gmailFolder, gmailLabels, messageId, original, part, world, type Phase } from './corpus.js';

export function scriptedTransport(count: number, phase: Phase, fault: string, logPath: string) {
  const state = world(count, phase); const head = String(100 + phase * 100); let retried = false;
  const expired = new Set<string>();
  const log = (entry: Record<string, unknown>) => appendFileSync(logPath, JSON.stringify(entry) + '\n', { mode: 0o600 });
  const failure = (status: number, options: unknown) => Object.assign(new Error('Synthetic provider response'), { response: { status, config: options, data: {} }, config: options });
  const idFrom = (value: string) => { assert.match(value, /^synthetic-\d+$/); return Number(value.slice(10)); };
  const gmail = async (options: { url: string | URL; method?: string; params?: Record<string, string | number | boolean> }) => {
    const url = new URL(options.url); assert.equal(url.origin, 'https://gmail.googleapis.com');
    const path = url.pathname; const params = options.params ?? {}; const method = options.method ?? 'GET';
    log({ provider: 'gmail', method, path }); assert.equal(method, 'GET'); let data: unknown;
    if (path.endsWith('/profile')) data = { emailAddress: 'synthetic@example.invalid', historyId: head, messagesTotal: state.messages.size };
    else if (path.endsWith('/labels')) data = { labels: [...folders.map(gmailFolder), 'UNREAD'].map(id => ({ id, name: id, type: id.startsWith('Label_') ? 'user' : 'system' })) };
    else if (path.endsWith('/messages')) {
      const ids = [...state.messages.values()].filter(m => m.present).map(m => ({ id: messageId(m.id) }));
      const offset = Number(params.pageToken ?? 0), end = offset + Number(params.maxResults ?? 100);
      data = { messages: ids.slice(offset, end), ...(end < ids.length ? { nextPageToken: String(end) } : {}) };
    } else if (path.endsWith('/history')) {
      if (phase === 2 && !expired.has('gmail')) { expired.add('gmail'); log({ fault: 'expired-cursor', provider: 'gmail' }); throw failure(404, options); }
      const ids = Number(params.startHistoryId) < Number(head) ? [...state.messages.keys()] : [];
      const offset = Number(params.pageToken ?? 0), end = offset + 100;
      data = { historyId: head, history: ids.slice(offset, end).map(id => ({ id: head, messages: [{ id: messageId(id), threadId: messageId(id) }] })),
        ...(end < ids.length ? { nextPageToken: String(end) } : {}) };
    } else {
      const match = path.match(/\/messages\/(synthetic-\d+)$/); assert.ok(match, 'Unexpected Gmail endpoint');
      if (fault === 'retry' && !retried) { retried = true; log({ fault: 'transient', provider: 'gmail' }); throw failure(503, options); }
      const id = idFrom(match[1]!); const message = state.messages.get(id); if (!message?.present) throw failure(404, options);
      const base = { id: messageId(id), threadId: messageId(id), historyId: head, internalDate: String(Date.parse(date)), labelIds: gmailLabels(message), sizeEstimate: original(id).length };
      const attachment = part(id);
      const headers = [{ name: 'From', value: 'sender@example.invalid' }, { name: 'Subject', value: `Synthetic ${id}` }, { name: 'Message-ID', value: `<${messageId(id)}@example.invalid>` }];
      const inlineText = { partId: '0', filename: '', mimeType: 'text/plain', headers: [], body: { size: Buffer.byteLength(body(id)), data: Buffer.from(body(id)).toString('base64url') } };
      const payload = attachment ? { partId: '', filename: '', mimeType: 'multipart/mixed', headers,
        parts: [inlineText, { partId: '1', filename: 'fixture.bin', mimeType: 'application/octet-stream', headers: [], body: { size: attachment.length, data: attachment.toString('base64url') } }] }
        : { ...inlineText, partId: '', headers };
      data = params.format === 'raw' ? { ...base, raw: original(id).toString('base64url') } : { ...base, snippet: body(id), payload };
    }
    return { data, status: 200, headers: new Headers(), config: options };
  };
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
  const graph: typeof fetch = async (input, init = {}) => {
    assert.ok(typeof input === 'string' || input instanceof URL); const url = new URL(input); assert.equal(url.origin, 'https://graph.microsoft.com');
    const path = url.pathname.replace(/mailfolders\('([^']+)'\)/i, 'mailFolders/$1').split('/').map(decodeURIComponent).join('/');
    const method = init.method ?? 'GET'; log({ provider: 'graph', method, path }); assert.equal(method, 'GET');
    assert.ok(new Headers(init.headers).get('prefer')?.includes('IdType="ImmutableId"')); assert.equal(init.redirect, 'error');
    if (path === '/v1.0/me/mailFolders') return json(200, { value: folders.map(id => ({ id, displayName: id, childFolderCount: 0 })) });
    const folder = path.match(/\/mailFolders\/(.+)\/messages\/delta$/i)?.[1];
    if (folder) {
      assert.ok(folders.includes(folder));
      if (phase === 2 && url.searchParams.has('$deltatoken') && !expired.has(folder)) {
        expired.add(folder); log({ fault: 'expired-cursor', provider: 'graph', folder }); return json(410, { error: { code: 'SyncStateNotFound' } });
      }
      // Include removals and moves from the old folder as well as current identities.
      const ids = [...state.messages.values()].filter(m => m.folder === folder || folders[m.id % 3] === folder).map(m => messageId(m.id));
      const offset = Number(url.searchParams.get('$skiptoken') ?? 0), end = offset + 100;
      const link = new URL(`https://graph.microsoft.com/v1.0/me/mailFolders/${encodeURIComponent(folder)}/messages/delta`);
      link.searchParams.set(end < ids.length ? '$skiptoken' : '$deltatoken', end < ids.length ? String(end) : head);
      return json(200, { value: ids.slice(offset, end).map(id => ({ id })), [end < ids.length ? '@odata.nextLink' : '@odata.deltaLink']: link.href });
    }
    const match = path.match(/\/messages\/(synthetic-\d+)(.*)$/); assert.ok(match, 'Unexpected Graph endpoint');
    if (fault === 'retry' && !retried) { retried = true; log({ fault: 'transient', provider: 'graph' }); return json(503, {}); }
    const id = idFrom(match[1]!); const message = state.messages.get(id); if (!message?.present) return json(404, { error: { code: 'ErrorItemNotFound' } });
    const attachment = part(id);
    if (match[2] === '/$value' || match[2] === '/attachments/part/$value') {
      const bytes = match[2] === '/$value' ? original(id) : attachment; assert.ok(bytes);
      return new Response(new Uint8Array(bytes), { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.length) } });
    }
    if (match[2] === '/attachments') return json(200, { value: attachment ? [{ id: 'part', name: 'fixture.bin', size: attachment.length, contentType: 'application/octet-stream', isInline: false, '@odata.type': '#microsoft.graph.fileAttachment' }] : [] });
    assert.equal(match[2], '');
    return json(200, { id: messageId(id), parentFolderId: message.folder, conversationId: messageId(id), subject: `Synthetic ${id}`, bodyPreview: body(id),
      body: { contentType: 'text', content: body(id) }, from: { emailAddress: { address: 'sender@example.invalid' } }, toRecipients: [],
      receivedDateTime: date, sentDateTime: date, hasAttachments: !!attachment, isRead: message.seen, isDraft: false, categories: [] });
  };
  return { gmail, graph };
}
