import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GmailSyncOptions } from './sync.js';
import type { GmailMessage, GmailHistoryRecord } from './types.js';
const root = mkdtempSync(join(tmpdir(), 'intentmail-gmail-sync-'));
const mask = process.umask(); process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db'); process.env.INTENTMAIL_MASTER_KEY = 'b'.repeat(64);
const { GmailOAuth } = await import('./oauth.js');
const { GmailClient } = await import('./client.js');
const { GmailSync, GMAIL_MAILBOX_FOLDER } = await import('./sync.js');
const { resumeAccountSync } = await import('../../sync/schedule.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../../storage/database.js');
const { listSyncFailures, retrySyncItem } = await import('../../sync/quarantine.js');
const { runMigrations } = await import('../../storage/migrations.js');
const { accountHealth } = await import('../../sync/health.js');
const { createAccount, getAccountById } = await import('../../storage/services/account-storage.js');
const { getEmailByProviderMessageId } = await import('../../storage/services/email-storage.js');
const { getAttachmentsByEmailId, updateAttachmentLocalPath } = await import('../../storage/services/attachment-storage.js');
const { listSourceArchives, readOriginal, readPreservedAttachment } = await import('../../storage/services/source-archive.js');
const { getFolderCursor, listFolders, listMessageSources } = await import('../../storage/services/folder-state.js');
const { issueAccessGrant, withAccessToken, withAccount } = await import('../../security/access.js');
const { approveFixtureAccount } = await import('../../../tests/helpers/account-permissions.js');
const { EmailProvider } = await import('../../types/account.js');
const { initSyncMetricsTable } = await import('../../storage/services/sync-metrics.js');
const { allTools } = await import('../../mcp/registry.js');
const { processPushNotification, pollNonPushAccounts } = await import('../../sync/sync-daemon.js');
let sequence = 0;
const credentials = { accessToken: 'synthetic', refreshToken: 'synthetic-refresh', expiresAt: '2099-01-01T00:00:00Z' };
const absent = () => Object.assign(new Error('synthetic missing'), { response: { status: 404, config: {}, data: {} }, config: {} });
function message(id: string, labels = ['INBOX']): GmailMessage {
  return { id, threadId: 'thread-' + id, labelIds: labels, historyId: '100', internalDate: '1796700000000', sizeEstimate: 100, snippet: 'synthetic',
    payload: { partId: '', filename: '', mimeType: 'text/plain', headers: [
      { name: 'From', value: '"Surname, Given" <sender@example.invalid>' }, { name: 'Subject', value: 'Synthetic ' + id },
      { name: 'Received', value: 'from mx.example.invalid by archive.example.invalid; Mon, 07 Dec 2026 10:00:00 +0000' },
    ], body: { size: 9, data: Buffer.from('synthetic').toString('base64url') } } };
}
type Params = { pageToken?: string; maxResults?: number; includeSpamTrash?: boolean; startHistoryId?: string; format?: string };
type History = { historyId: string; history: GmailHistoryRecord[]; nextPageToken?: string };
function fixture(initial: GmailMessage[] = []) {
  const account = createAccount({ provider: EmailProvider.GMAIL, email: `gmail-${++sequence}@example.invalid`, tokens: credentials });
  approveFixtureAccount(account.id, 'archive');
  const grant = issueAccessGrant({ label: 'read-only collector', accountIds: [account.id], capabilities: ['read', 'sync'] });
  const messages = new Map(initial.map(m => [m.id, structuredClone(m)]));
  const state = {
    head: '100', messages, bodies: new Map<string, { data: string; size: number }>(), calls: [] as Array<{ path: string; method: string; params: Params }>, signals: [] as AbortSignal[],
    onGet: undefined as undefined | ((id: string) => void | Promise<void>),
    onList: undefined as undefined | ((params: Params) => { messages: Array<{ id: string }>; nextPageToken?: string }),
    history: (_params: Params): History => ({ historyId: state.head, history: [] }),
  };
  const transport = vi.fn(async (options: { url: string | URL; method?: string; params?: Params; signal?: AbortSignal }) => {
    const url = new URL(options.url); const path = url.pathname; const params = options.params ?? {};
    state.calls.push({ path, method: options.method ?? 'GET', params: structuredClone(params) });
    if (options.signal) state.signals.push(options.signal);
    expect(options.method ?? 'GET').toBe('GET');
    let data: unknown;
    if (path.endsWith('/profile')) data = { emailAddress: account.email, messagesTotal: messages.size, historyId: state.head };
    else if (path.endsWith('/labels')) data = { labels: ['INBOX', 'SENT', 'SPAM', 'TRASH', 'UNREAD', 'STARRED', 'Label_project'].map(id => ({ id, name: id, type: id.startsWith('Label_') ? 'user' : 'system' })) };
    else if (path.endsWith('/history')) data = state.history(params);
    else if (path.endsWith('/messages')) {
      if (state.onList) data = state.onList(params);
      else {
        const ids = [...messages.keys()].filter(id => params.includeSpamTrash || !messages.get(id)!.labelIds.some(l => ['SPAM', 'TRASH'].includes(l)));
        const offset = Number(params.pageToken ?? 0); const end = offset + Number(params.maxResults ?? 100);
        data = { messages: ids.slice(offset, end).map(id => ({ id })), ...(end < ids.length ? { nextPageToken: String(end) } : {}) };
      }
    } else if (/\/attachments\//.test(path)) {
      const ids = path.match(/\/messages\/([^/]+)\/attachments\/([^/]+)$/)!;
      data = state.bodies.get(ids[1] + ':' + ids[2]); if (!data) throw absent();
    } else {
      const id = path.match(/\/messages\/([^/]+)$/)?.[1];
      if (!id) throw new Error('Unexpected Gmail endpoint: ' + path);
      await state.onGet?.(id); if (!messages.has(id)) throw absent();
      const message = structuredClone(messages.get(id)!);
      if (params.format === 'raw') {
        const raw = message.raw ?? Buffer.from(`Subject: Synthetic ${id}\r\n\r\nsynthetic`).toString('base64url');
        delete message.payload; data = { ...message, raw };
      } else { delete message.raw; data = message; }
    }
    return { data, status: 200, headers: new Headers(), config: options };
  });
  const oauth = new GmailOAuth({ clientId: 'synthetic', clientSecret: 'synthetic', redirectUri: 'http://localhost/cb' });
  oauth.setCredentials(credentials); oauth.getClient().transporter.request = transport as never;
  // Cursor/page tests inject one terminal provider result; actual transport retries have their own suite.
  const client = new GmailClient(oauth, { maxRetries: 0 });
  const scoped = <T>(fn: () => Promise<T>) => withAccessToken(grant.token, () => withAccount(account.id, fn));
  const run = (options?: GmailSyncOptions) => scoped(() => new GmailSync(client, account.id).run(options));
  const cursor = () => getFolderCursor(account.id, GMAIL_MAILBOX_FOLDER)!;
  const email = (id: string) => getEmailByProviderMessageId(account.id, id);
  return { account, state, client, transport, run, scoped, cursor, email, grant };
}
beforeAll(async () => { vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Unexpected network'); })); await initDatabase(); runMigrations(); initSyncMetricsTable(); });
afterAll(() => { closeDatabase(); vi.restoreAllMocks(); vi.unstubAllGlobals(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });

describe('durable read-only Gmail sync through the real SDK client', () => {
  it('keeps purged mail excluded after a cursor reset without deleting provider mail or refetching its body', async () => {
    const { purgeFixtureArchive } = await import('../../../tests/helpers/archive-purge.js');
    const f = fixture([message('purged'), message('retained')]); await f.run();
    const count = f.state.calls.length;
    await purgeFixtureArchive(f.account.id, { emailIds: [f.email('purged')!.id] });
    expect(f.state.calls).toHaveLength(count); expect(f.state.messages.has('purged')).toBe(true);
    getDatabase().prepare('DELETE FROM sync_cursors WHERE account_id=?').run(f.account.id);
    expect(await f.run()).toMatchObject({ caughtUp: true, messagesAdded: 0, messagesDeleted: 0 });
    expect(f.email('purged')).toBeNull(); expect(f.email('retained')).not.toBeNull();
    expect(f.state.calls.slice(count).some(c => c.path.endsWith('/messages/purged'))).toBe(false);
    expect(listSourceArchives(f.account.id).items.map(s => s.remoteId)).toEqual(['retained']);
    expect(listSyncFailures(f.account.id).items).toEqual([]);
  });
  it('backfills a pre-preservation ready cursor in bounded pages without duplicating normalized mail', async () => {
    const f = fixture([message('one'), message('two')]); await f.run();
    getDatabase().prepare('DELETE FROM archive_sources WHERE account_id=?').run(f.account.id);
    getDatabase().prepare("UPDATE sync_cursors SET cursor_json=json_remove(cursor_json,'$.archiveVersion') WHERE account_id=?").run(f.account.id);
    closeDatabase(); await initDatabase();
    expect(await f.run({ maxMessages: 1, maxPages: 1 })).toMatchObject({ caughtUp: false, syncType: 'initial', messagesAdded: 0 });
    expect(accountHealth(f.account.id)).toMatchObject({ coverage: { state: 'partial' }, sync: { lastAttempt: { outcome: 'partial' } } });
    expect(listSourceArchives(f.account.id).items).toHaveLength(1);
    expect(await f.run()).toMatchObject({ caughtUp: true, messagesAdded: 0 });
    expect(accountHealth(f.account.id)).toMatchObject({ coverage: { state: 'complete' }, sync: { lastAttempt: { outcome: 'complete' }, lastDurableSuccessAt: expect.any(Number) } });
    expect(listSourceArchives(f.account.id).items).toHaveLength(2);
  });
  it('preserves exact original and nested attachment bytes across restart and offline retrieval', async () => {
    const bytes = Buffer.from([0, 255, 128, 13, 10, 42]);
    const raw = Buffer.from('From: sender@example.invalid\r\nSubject: =?UTF-8?B?Y2Fmw6k=?=\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=outer\r\n\r\n' +
      '--outer\r\nContent-Type: text/plain; charset=utf-8\r\n\r\ncafé\r\n--outer\r\nContent-Type: application/octet-stream\r\n' +
      'Content-Disposition: attachment; filename="../../binary.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\n' + bytes.toString('base64') + '\r\n--outer--\r\n');
    const m = message('original'); m.raw = raw.toString('base64url');
    m.payload!.parts = [{ partId: '1', mimeType: 'multipart/mixed', headers: [], body: { size: 0 }, parts: [
      { partId: '1.1', filename: '../../binary.bin', mimeType: 'application/octet-stream', headers: [], body: { size: bytes.length, attachmentId: 'binary' } },
      { partId: '1.2', filename: 'empty.bin', mimeType: 'application/octet-stream', headers: [], body: { size: 0, data: '' } },
    ] }];
    const f = fixture([m]); f.state.bodies.set('original:binary', { data: bytes.toString('base64url'), size: bytes.length });
    await f.run(); closeDatabase(); await initDatabase();
    const sources = listSourceArchives(f.account.id).items;
    expect(sources).toHaveLength(1); expect(sources[0]).toMatchObject({ parseStatus: 'parsed', provenance: 'provider-original', availability: 'available', size: raw.length });
    expect(readOriginal(f.account.id, sources[0].id)).toEqual(raw);
    const calls = f.state.calls.length;
    expect(readPreservedAttachment(f.email(m.id)!.id, 'binary')).toEqual(bytes);
    expect(readPreservedAttachment(f.email(m.id)!.id, 'gmail:part:1.2')).toEqual(Buffer.alloc(0));
    expect(f.state.calls).toHaveLength(calls);
    f.state.history = () => ({ historyId: '200', history: [{ id: '180', messages: [{ id: m.id, threadId: m.threadId }] }] });
    await f.run(); expect(listSourceArchives(f.account.id).items.map(s => s.id)).toEqual([sources[0].id]);
    expect(f.state.calls.filter(c => c.path.endsWith('/messages/original')).map(c => c.params.format)).toEqual(['full', 'raw', 'full', 'raw']);
  });
  it('retains originals and the old cursor when parsed metadata or attachment capture fails', async () => {
    const m = message('invalid-date'); m.internalDate = 'invalid'; const f = fixture([m]);
    await expect(f.run()).rejects.toThrow('INVALID_MESSAGE_DATE');
    expect(listSourceArchives(f.account.id).items[0]).toMatchObject({ parseStatus: 'failed', diagnostic: 'INVALID_MESSAGE_METADATA', availability: 'available' });
    expect(f.email(m.id)).toBeNull(); expect(f.cursor().cursor).toMatchObject({ phase: 'backfill' });
    const large = message('oversized'); large.payload!.parts = [{ partId: '1', filename: 'large.bin', mimeType: 'application/octet-stream', headers: [], body: { size: 64 * 1024 * 1024 + 1, attachmentId: 'large' } }];
    const g = fixture([large]); await expect(g.run()).rejects.toThrow('MESSAGE_TOO_LARGE');
    expect(g.state.calls.some(c => c.path.includes('/attachments/'))).toBe(false);
    expect(listSourceArchives(g.account.id).items[0]).toMatchObject({ parseStatus: 'failed', diagnostic: 'ATTACHMENT_CAPTURE_FAILED', availability: 'available' });
    expect(g.email(large.id)).toBeNull(); expect(g.cursor().cursor).toMatchObject({ phase: 'backfill' });
  });
  it('rejects malformed original base64 instead of archiving silently altered bytes', async () => {
    for (const raw of ['!!!!', 'YQgarbage=', 'YR', 'A']) {
      const m = message('bad-encoding'); m.raw = raw; const f = fixture([m]);
      await expect(f.run()).rejects.toThrow('INVALID_MESSAGE_STRUCTURE');
      expect(listSourceArchives(f.account.id).items).toEqual([]); expect(f.email(m.id)).toBeNull();
      expect(listSyncFailures(f.account.id).items[0]).toMatchObject({ reason: 'INVALID_MESSAGE_STRUCTURE' });
    }
  });
  it('resumes paginated all-mail backfill after reopening SQLite and replays arrivals from the earlier baseline', async () => {
    const f = fixture([message('inbox'), message('sent', ['SENT']), message('archived', ['Label_project']), message('spam', ['SPAM']), message('trash', ['TRASH'])]);
    const listedSnapshot = ['inbox', 'sent', 'archived', 'spam', 'trash'];
    f.state.onList = params => { const start = Number(params.pageToken ?? 0); const end = start + Number(params.maxResults);
      return { messages: listedSnapshot.slice(start, end).map(id => ({ id })), ...(end < listedSnapshot.length ? { nextPageToken: String(end) } : {}) }; };
    expect(await f.run({ maxMessages: 2, maxPages: 1 })).toMatchObject({ caughtUp: false, phase: 'backfill', messagesAdded: 2, newHistoryId: '' });
    expect(f.cursor().cursor).toMatchObject({ historyId: '100', pageToken: '2' });
    expect(f.state.calls[0].path).toMatch(/profile$/);
    closeDatabase(); await initDatabase();
    f.state.messages.set('arrived', message('arrived', ['SENT', 'Label_project'])); f.state.head = '150';
    f.state.history = params => { expect(params.startHistoryId).toBe('100'); expect(f.email('arrived')).toBeNull(); return { historyId: '150', history: [{ id: '149', messagesAdded: [{ message: { id: 'arrived', threadId: 'thread-arrived' } }] }] }; };
    let result = await f.run({ maxMessages: 2 });
    while (!result.caughtUp) result = await f.run({ maxMessages: 2 });
    expect(result.newHistoryId).toBe('150');
    expect(getDatabase().prepare('SELECT COUNT(*) n FROM emails WHERE account_id=?').get(f.account.id)).toEqual({ n: 6 });
    expect(f.email('inbox')).toMatchObject({ from: { address: 'sender@example.invalid', name: 'Surname, Given' }, to: [], receivedAt: '2026-12-08T03:20:00.000Z' });
    expect(listFolders(f.account.id).find(x => x.folderId === 'Label_project')?.selected).toBe(true);
    const memberships = listMessageSources(f.account.id, f.email('arrived')!.id);
    expect(memberships.filter(m => m.present).map(m => m.folderId).sort()).toEqual(['Label_project', 'SENT', GMAIL_MAILBOX_FOLDER].sort());
    expect(f.state.calls.filter(c => c.path.endsWith('/messages')).every(c => c.params.includeSpamTrash === true)).toBe(true);
    f.state.history = () => ({ historyId: '150', history: [] });
    const count = getDatabase().prepare('SELECT COUNT(*) n FROM message_sources WHERE account_id=?').get(f.account.id);
    expect(await f.run()).toMatchObject({ caughtUp: true, messagesAdded: 0 });
    expect(getDatabase().prepare('SELECT COUNT(*) n FROM message_sources WHERE account_id=?').get(f.account.id)).toEqual(count);
  });
  it('handles empty mailboxes using the profile baseline without fetching a nonexistent message', async () => {
    const f = fixture(); expect(await f.run()).toMatchObject({ caughtUp: true, newHistoryId: '100', messagesAdded: 0 });
    expect(f.state.calls.some(c => /\/messages\//.test(c.path))).toBe(false);
  });
  it('replays later label changes for the same message across history pages and advances only at the terminal page', async () => {
    const f = fixture([message('one')]); await f.run();
    f.state.history = params => {
      f.state.messages.get('one')!.labelIds = params.pageToken ? ['SENT', 'Label_project'] : ['STARRED'];
      return { historyId: '200', ...(params.pageToken ? {} : { nextPageToken: 'history-next' }), history: [{ id: params.pageToken ? '180' : '150', labelsAdded: [{ message: { id: 'one', threadId: 'one' }, labelIds: ['synthetic'] }] }] };
    };
    expect(await f.run({ maxPages: 1 })).toMatchObject({ caughtUp: false, labelsChanged: 1, newHistoryId: '100' });
    expect(f.cursor().cursor).toMatchObject({ historyId: '100', pageToken: 'history-next' });
    expect(await f.run()).toMatchObject({ caughtUp: true, labelsChanged: 1, newHistoryId: '200' });
    expect(f.email('one')?.labels).toEqual(['Label_project', 'SENT']);
    expect(listMessageSources(f.account.id, f.email('one')!.id).filter(m => m.present).map(m => m.folderId)).not.toContain('STARRED');
  });
  it('preserves local content on provider deletion and treats messages disappearing between list/get as absent', async () => {
    const f = fixture([message('deleted')]); await f.run(); f.state.messages.delete('deleted');
    f.state.history = () => ({ historyId: '200', history: [{ id: '180', messagesDeleted: [{ message: { id: 'deleted', threadId: 'deleted' } }] }] });
    expect(await f.run()).toMatchObject({ messagesDeleted: 1, caughtUp: true });
    expect(f.email('deleted')?.bodyText).toBe('synthetic'); expect(listMessageSources(f.account.id, f.email('deleted')!.id).every(m => !m.present)).toBe(true);
    const vanished = fixture([message('gone')]); vanished.state.onGet = id => { vanished.state.messages.delete(id); };
    expect(await vanished.run()).toMatchObject({ caughtUp: true, messagesAdded: 0 });
  });
  it('rolls back a whole page and its continuation on storage failure, then replays without duplicate source records', async () => {
    const f = fixture([message('good'), message('bad')]);
    getDatabase().exec(`CREATE TRIGGER fail_gmail_page BEFORE INSERT ON emails WHEN NEW.provider_message_id='bad' BEGIN SELECT RAISE(ABORT,'synthetic page failure'); END;`);
    await expect(f.run()).rejects.toThrow();
    expect(f.email('good')).toBeNull(); expect(f.cursor().cursor).toMatchObject({ phase: 'backfill', historyId: '100' });
    expect(getAccountById(f.account.id)?.syncState?.lastHistoryId).toBeUndefined();
    getDatabase().exec('DROP TRIGGER fail_gmail_page'); resumeAccountSync(f.account.id); expect(await f.run()).toMatchObject({ caughtUp: true, messagesAdded: 2 });
    expect(getDatabase().prepare('SELECT COUNT(*) n FROM message_sources WHERE account_id=?').get(f.account.id)).toEqual({ n: 4 });
  });
  it('retries a failed backfill identity even if it disappeared from the provider listing', async () => {
    const bad = message('gone'); bad.internalDate = 'invalid'; const f = fixture([bad]);
    await expect(f.run()).rejects.toThrow('INVALID_MESSAGE_DATE');
    const failure = listSyncFailures(f.account.id).items[0]; const cursor = f.cursor();
    f.state.messages.delete('gone');
    retrySyncItem(f.account.id, failure.id);
    expect(await f.run({ maxPages: 1 })).toMatchObject({ caughtUp: false, messagesProcessed: 1 });
    expect(f.cursor().cursor).toEqual(cursor.cursor);
    expect(listSyncFailures(f.account.id, { includeResolved: true }).items[0]).toMatchObject({ status: 'resolved', resolution: 'absent' });
    expect(await f.run()).toMatchObject({ caughtUp: true }); expect(f.email('gone')).toBeNull();
  });
  it('does not skip provider errors or malformed messages and retains a retryable pending history page', async () => {
    const f = fixture([message('one')]); await f.run();
    f.state.history = () => ({ historyId: '200', history: [{ id: '180', messagesAdded: [{ message: { id: 'two', threadId: 'two' } }] }] });
    f.state.messages.set('two', message('two')); f.state.onGet = () => { throw Object.assign(new Error('synthetic transient'), { code: 503 }); };
    await expect(f.run()).rejects.toThrow('synthetic transient'); expect(f.cursor().cursor).toMatchObject({ historyId: '100', pending: { ids: ['two'] } });
    f.state.onGet = undefined; f.state.messages.get('two')!.internalDate = 'bad'; resumeAccountSync(f.account.id);
    await expect(f.run()).rejects.toThrow('INVALID_MESSAGE_DATE'); expect(f.email('two')).toBeNull();
    f.state.messages.get('two')!.internalDate = '1796700000000';
    const failure = listSyncFailures(f.account.id).items[0];
    expect(failure).toMatchObject({ remoteId: 'two', reason: 'INVALID_MESSAGE_DATE', status: 'blocked', attempts: 1 });
    const calls = f.state.calls.length;
    resumeAccountSync(f.account.id); // Account resume never acknowledges a quarantined message.
    await expect(f.run()).rejects.toMatchObject({ code: 'SYNC_ITEM_QUARANTINED' });
    expect(f.state.calls.slice(calls).some(c => c.path.endsWith('/messages/two'))).toBe(false);
    retrySyncItem(f.account.id, failure.id);
    expect(await f.run()).toMatchObject({ caughtUp: true, newHistoryId: '200' });
    expect(f.state.calls.filter(c => c.path.endsWith('/history'))).toHaveLength(2); // initial plus persisted failed page
  });
  it('slices large history pages durably across restarts without moving the baseline early', async () => {
    const f = fixture(); await f.run(); for (const id of ['one', 'two', 'three']) f.state.messages.set(id, message(id));
    f.state.history = () => ({ historyId: '200', history: [{ id: '180', messagesAdded: [...f.state.messages.keys()].map(id => ({ message: { id, threadId: id } })) }] });
    expect(await f.run({ maxMessages: 1 })).toMatchObject({ caughtUp: false, messagesAdded: 1, newHistoryId: '100' });
    expect(f.cursor().cursor).toMatchObject({ pending: { ids: ['two', 'three'] }, historyId: '100' });
    closeDatabase(); await initDatabase();
    expect(await f.run({ maxMessages: 1 })).toMatchObject({ caughtUp: false, messagesAdded: 1 });
    expect(await f.run({ maxMessages: 1 })).toMatchObject({ caughtUp: true, messagesAdded: 1, newHistoryId: '200' });
    expect(f.state.calls.filter(c => c.path.endsWith('/history'))).toHaveLength(2);
  });
  it('recovers expired history with bounded reconciliation including records absent from the new listing', async () => {
    const f = fixture([message('old'), message('deleted')]); await f.run(); f.state.messages.delete('deleted'); f.state.messages.set('new', message('new')); f.state.head = '300';
    f.state.history = params => { if (params.startHistoryId === '100') throw absent(); return { historyId: '350', history: [] }; };
    expect(await f.run({ maxPages: 1 })).toMatchObject({ caughtUp: false, phase: 'backfill', newHistoryId: '100' });
    let result = await f.run({ maxMessages: 1 }); let runs = 1;
    while (!result.caughtUp && runs++ < 10) result = await f.run({ maxMessages: 1 });
    expect(result).toMatchObject({ caughtUp: true, newHistoryId: '350' }); expect(f.email('new')).not.toBeNull();
    expect(f.email('deleted')?.bodyText).toBe('synthetic'); expect(listMessageSources(f.account.id, f.email('deleted')!.id).every(m => !m.present)).toBe(true);
  });
  it('ignores legacy account checkpoints and safely reconciles a changed Spam/Trash selection', async () => {
    const f = fixture([message('inbox'), message('spam', ['SPAM'])]);
    getDatabase().prepare("UPDATE accounts SET last_history_id='999999' WHERE id=?").run(f.account.id);
    expect(await f.run({ includeSpamTrash: false })).toMatchObject({ syncType: 'initial', caughtUp: true }); expect(f.email('spam')).toBeNull();
    expect(listFolders(f.account.id).find(x => x.folderId === 'SPAM')?.selected).toBe(false);
    expect(await f.run({ includeSpamTrash: true })).toMatchObject({ syncType: 'initial', caughtUp: true }); expect(f.email('spam')).not.toBeNull();
    expect(await f.run({ includeSpamTrash: false })).toMatchObject({ caughtUp: true });
    expect(f.email('spam')).not.toBeNull(); expect(listMessageSources(f.account.id, f.email('spam')!.id).every(m => !m.present)).toBe(true);
  });
  it('preserves attachment identities and cached paths during history replay', async () => {
    const m = message('attachment'); m.payload!.parts = [{ partId: '1', mimeType: 'multipart/mixed', headers: [], body: { size: 0 }, parts: [{ partId: '1.1', filename: 'fixture.txt', mimeType: 'text/plain', headers: [], body: { size: 9, attachmentId: 'attachment-one' } }] }];
    const f = fixture([m]); f.state.bodies.set('attachment:attachment-one', { data: Buffer.from('synthetic').toString('base64url'), size: 9 });
    await f.run(); const email = f.email(m.id)!; expect(email.hasAttachments).toBe(true);
    const attachment = getAttachmentsByEmailId(email.id)[0]; updateAttachmentLocalPath(attachment.id, join(root, 'synthetic-cache'));
    f.state.history = () => ({ historyId: '200', history: [{ id: '180', messages: [{ id: m.id, threadId: m.id }] }] }); await f.run();
    expect(getAttachmentsByEmailId(email.id)[0]).toMatchObject({ id: attachment.id, localPath: join(root, 'synthetic-cache') });
  });
  it('rejects a stale page when another collector commits while its message fetch is in flight', async () => {
    const f = fixture([message('one')]); await f.run();
    f.state.head = '200'; f.state.history = () => ({ historyId: '200', history: [{ id: '180', messages: [{ id: 'one', threadId: 'one' }] }] });
    let peerRan = false;
    f.state.onGet = async () => { if (!peerRan) {
      peerRan = true; getDatabase().prepare('UPDATE sync_schedule SET expires_at=0 WHERE account_id=?').run(f.account.id);
      await f.run();
    } };
    await expect(f.run()).rejects.toMatchObject({ code: 'SYNC_LEASE_LOST' }); expect(f.cursor().cursor).toMatchObject({ historyId: '200', phase: 'ready' });
  });
  it('rejects a duplicate collector before another Gmail request', async () => {
    const f = fixture([message('one')]); let checked = false;
    f.state.onGet = async () => {
      const requests = f.state.calls.length;
      await expect(f.run()).rejects.toMatchObject({ code: 'SYNC_IN_PROGRESS' });
      expect(f.state.calls).toHaveLength(requests); checked = true;
    };
    expect(await f.run()).toMatchObject({ caughtUp: true }); expect(checked).toBe(true);
  });
  it('rejects ingestion revoked during fetch without advancing the page', async () => {
    const f = fixture([message('one')]); f.state.onGet = () => { getDatabase().prepare("UPDATE account_content_policy SET policy='{}' WHERE account_id=?").run(f.account.id); };
    await expect(f.run()).rejects.toThrow('disclosure'); expect(f.email('one')).toBeNull(); expect(f.cursor().cursor).toMatchObject({ phase: 'backfill' });
  });
  it('cancels the Gmail transport and rejects a late body without advancing its page', async () => {
    const f = fixture([message('one')]); const controller = new AbortController(); let resume!: () => void;
    const body = new Promise<void>(resolve => { resume = resolve; });
    f.state.onGet = () => { controller.abort(); return body; };
    await expect(f.run({ signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.state.signals.length).toBe(f.state.calls.length);
    expect(f.state.signals.every(signal => signal.aborted)).toBe(true);
    resume(); await new Promise(resolve => setImmediate(resolve));
    expect(f.email('one')).toBeNull(); expect(f.cursor().cursor).toMatchObject({ phase: 'backfill' });
    f.state.onGet = undefined; expect(await f.run()).toMatchObject({ caughtUp: true, messagesAdded: 1 });
  });
  it('resets an expired listing token within the page budget and preserves already archived mail', async () => {
    const f = fixture([message('one'), message('two')]); await f.run({ maxMessages: 1 });
    expect(f.cursor().cursor).toMatchObject({ pageToken: '1' });
    f.state.onList = params => { if (params.pageToken) throw Object.assign(new Error('synthetic invalid page'), { response: { status: 400, config: {} } });
      return { messages: [{ id: 'one' }, { id: 'two' }] }; };
    expect(await f.run({ maxPages: 1 })).toMatchObject({ phase: 'backfill', caughtUp: false });
    expect(f.email('one')).not.toBeNull();
    expect(await f.run()).toMatchObject({ caughtUp: true, messagesAdded: 1 });
  });
  it('fails closed on an invalid history response without advancing the last successful checkpoint', async () => {
    const f = fixture([message('one')]); await f.run(); const before = f.cursor();
    f.state.history = () => ({ historyId: '', history: [] });
    await expect(f.run()).rejects.toThrow('INVALID_HISTORY_ID'); expect(f.cursor()).toEqual(before);
    f.state.history = () => ({ historyId: '50', history: [] }); resumeAccountSync(f.account.id);
    await expect(f.run()).rejects.toThrow('INVALID_HISTORY_PAGE'); expect(f.cursor()).toEqual(before);
  });
  it('archives unlabeled mail and external MIME text bodies with their declared charset', async () => {
    const m = message('external', []); delete (m as Partial<GmailMessage>).labelIds;
    m.payload!.headers.push({ name: 'Content-Type', value: 'text/plain; charset=iso-8859-1' });
    m.payload!.body = { size: 4, attachmentId: 'body-part' };
    const f = fixture([m]); f.state.bodies.set('external:body-part', { data: Buffer.from([99, 97, 102, 233]).toString('base64url'), size: 4 });
    expect(await f.run()).toMatchObject({ caughtUp: true }); expect(f.email(m.id)).toMatchObject({ labels: [], bodyText: 'café', hasAttachments: false });
    expect(listMessageSources(f.account.id, f.email(m.id)!.id).filter(m => m.present)).toHaveLength(1);
    expect(f.state.calls.filter(c => /\/attachments\//.test(c.path))).toHaveLength(1);
  });
  it('keeps the checkpoint retryable when a separate MIME body is missing or truncated', async () => {
    const m = message('body'); m.payload!.body = { size: 4, attachmentId: 'part' }; const f = fixture([m]);
    await expect(f.run()).rejects.toThrow('synthetic missing'); expect(f.email(m.id)).toBeNull();
    f.state.bodies.set('body:part', { size: 4, data: 'YQ' }); resumeAccountSync(f.account.id);
    await expect(f.run()).rejects.toThrow('TRUNCATED_MESSAGE_BODY'); expect(f.email(m.id)).toBeNull();
    f.state.bodies.set('body:part', { size: 4, data: Buffer.from('mail').toString('base64url') });
    retrySyncItem(f.account.id, listSyncFailures(f.account.id).items[0].id);
    expect(await f.run()).toMatchObject({ caughtUp: true }); expect(f.email(m.id)?.bodyText).toBe('mail');
  });
  it('clears unqualified legacy success metadata while the first canonical backfill remains incomplete', async () => {
    const f = fixture([message('one'), message('two')]);
    getDatabase().prepare("UPDATE accounts SET last_history_id='999999',last_sync_at='2026-01-01' WHERE id=?").run(f.account.id);
    expect(await f.run({ maxMessages: 1 })).toMatchObject({ caughtUp: false, newHistoryId: '' });
    expect(getAccountById(f.account.id)?.syncState?.lastHistoryId).toBeUndefined();
    expect(getAccountById(f.account.id)?.syncState?.lastSyncAt).toBeUndefined();
    expect(await f.run()).toMatchObject({ caughtUp: true, newHistoryId: '100' });
  });
  it('uses the same durable cursor from the public sync tool, push wakeups and polling', async () => {
    // The real factory remains in use; only its OAuth transport is replaced with synthetic HTTP.
    const f = fixture([message('one'), message('two')]);
    for (const name of ['GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET']) vi.stubEnv(name, 'synthetic');
    const original = GmailOAuth.prototype.getClient;
    const spy = vi.spyOn(GmailOAuth.prototype, 'getClient').mockImplementation(function (this: InstanceType<typeof GmailOAuth>) {
      const client = original.call(this); client.transporter.request = f.transport as never; return client;
    });
    try {
      const result = JSON.parse((await withAccessToken(f.grant.token, () => allTools.find(t => t.definition.name === 'mail_sync')!.handler({ accountId: f.account.id, maxMessages: 1 }))).content[0].text);
      expect(result).toMatchObject({ success: true, caughtUp: false, phase: 'backfill' });
      expect(getAccountById(f.account.id)?.syncState?.lastHistoryId).toBeUndefined();
      // An unfinished cursor must continue polling even when push is enabled.
      getDatabase().prepare('UPDATE accounts SET is_active=0 WHERE id<>?').run(f.account.id);
      getDatabase().prepare('UPDATE accounts SET push_enabled=1 WHERE id=?').run(f.account.id);
      expect(await pollNonPushAccounts()).toMatchObject({ polled: 1, errors: [] });
      expect(f.cursor().cursor).toMatchObject({ phase: 'ready', historyId: '100' });
      expect(await processPushNotification(f.account.email, '999999999999')).toMatchObject({ success: true });
      expect(await pollNonPushAccounts()).toMatchObject({ polled: 0, errors: [] });
      expect(f.state.calls.filter(c => c.path.endsWith('/history')).every(c => c.params.startHistoryId === '100')).toBe(true);
      // A failed ready mailbox must poll again even if no additional notification arrives.
      let failHistory = true;
      f.state.history = () => {
        if (failHistory) throw Object.assign(new Error('synthetic unavailable'), { response: { status: 503, headers: new Headers({ 'retry-after': '3600' }) } });
        return { historyId: '100', history: [] };
      };
      expect(await processPushNotification(f.account.email, '100')).toMatchObject({ success: false });
      const count = f.state.calls.length;
      expect(await pollNonPushAccounts()).toMatchObject({ polled: 0 });
      expect(f.state.calls).toHaveLength(count); // Admission rejects before factory/SDK dispatch.
      failHistory = false;
      const { getSyncSchedule } = await import('../../sync/schedule.js');
      const now = vi.spyOn(Date, 'now').mockReturnValue(getSyncSchedule(f.account.id).nextAttemptAt! + 1);
      try {
        expect(await pollNonPushAccounts()).toMatchObject({ polled: 1, errors: [] });
        expect(await pollNonPushAccounts()).toMatchObject({ polled: 0, errors: [] });
        resumeAccountSync(f.account.id);
        expect(await pollNonPushAccounts()).toMatchObject({ polled: 1, errors: [] });
        expect(await pollNonPushAccounts()).toMatchObject({ polled: 0, errors: [] });
      } finally { now.mockRestore(); }
    } finally { spy.mockRestore(); vi.unstubAllEnvs(); }
  });
});

it('collects from the scoped OAuth timer entry point and resumes a second activation', async () => {
  const { collectOAuthAccount } = await import('../../cli/commands/oauth-sync.js');
  const f = fixture([message('timer-message')]);
  const other = fixture([]);
  const tokenFile = join(root, 'timer.token');
  const secretFile = join(root, 'timer.secret');
  writeFileSync(tokenFile, f.grant.token, { mode: 0o600 });
  writeFileSync(secretFile, 'synthetic-only', { mode: 0o400 });
  const originalTokenFile = process.env.INTENTMAIL_ACCESS_TOKEN_FILE;
  const originalSecretFile = process.env.GMAIL_CLIENT_SECRET_FILE;
  process.env.INTENTMAIL_ACCESS_TOKEN_FILE = tokenFile;
  process.env.GMAIL_CLIENT_SECRET_FILE = secretFile;
  vi.stubEnv('GMAIL_CLIENT_ID', 'synthetic');
  const original = GmailOAuth.prototype.getClient;
  const spy = vi.spyOn(GmailOAuth.prototype, 'getClient').mockImplementation(function (this: InstanceType<typeof GmailOAuth>) {
    const client = original.call(this); client.transporter.request = f.transport as never; return client;
  });
  try {
    await expect(collectOAuthAccount(other.account.id)).rejects.toThrow();
    await collectOAuthAccount(f.account.id);
    await collectOAuthAccount(f.account.id);
    await initDatabase();
    expect(f.email('timer-message')).toBeTruthy();
    expect(other.email('timer-message')).toBeNull();
  } finally {
    if (originalTokenFile === undefined) delete process.env.INTENTMAIL_ACCESS_TOKEN_FILE;
    else process.env.INTENTMAIL_ACCESS_TOKEN_FILE = originalTokenFile;
    if (originalSecretFile === undefined) delete process.env.GMAIL_CLIENT_SECRET_FILE;
    else process.env.GMAIL_CLIENT_SECRET_FILE = originalSecretFile;
    spy.mockRestore(); vi.unstubAllEnvs();
    await initDatabase();
  }
});
