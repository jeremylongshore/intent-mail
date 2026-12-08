import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { imapServer, testTls, rawMessage } from '../../tests/helpers/imap-server.js';
import { EmailProvider } from '../types/account.js';

const directory = mkdtempSync(join(tmpdir(), 'intentmail-imap-sync-'));
const oldMask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(directory, 'mail.db');
process.env.TEST_SYNC_PASSWORD = 'synthetic-password';
const { approveFixtureAccount } = await import('../../tests/helpers/account-permissions.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { createAccount, getAccountById } = await import('../storage/services/account-storage.js');
const { saveImapProfile, getImapProfile } = await import('../storage/services/imap-profile.js');
const { syncImapAccount } = await import('./imap-sync.js');
const { getFolderCursor, upsertFolder } = await import('../storage/services/folder-state.js');
const { startImapCollector } = await import('../sync/imap-collector.js');
const { upsertEmail, searchEmails, searchEmailsWithGmailQuery, getEmailByProviderMessageId } = await import('../storage/services/email-storage.js');
let certificates: ReturnType<typeof testTls>;
const servers: Awaited<ReturnType<typeof imapServer>>[] = [];
beforeAll(async () => { certificates = testTls(); await initDatabase(); runMigrations(); });
afterEach(async () => { for (const server of servers.splice(0)) await server.close(); vi.restoreAllMocks(); });
afterAll(() => { closeDatabase(); process.umask(oldMask); certificates.cleanup(); rmSync(directory, { recursive: true, force: true }); });
let counter = 0;
async function setup(options: Record<string, unknown> = {}, idle = true) {
  const server = await imapServer(certificates, idle); servers.push(server);
  const account = createAccount({ provider: EmailProvider.IMAP, email: `fixture-${++counter}@example.test` });
  approveFixtureAccount(account.id);
  const connection = { host: '127.0.0.1', port: server.port, tls: 'implicit', user: account.email,
    password: { kind: 'env', name: 'TEST_SYNC_PASSWORD' }, preset: 'generic', readOnly: true, ca: certificates.cert.toString() };
  saveImapProfile(account.id, connection, options);
  return { server, account, connection };
}
function emails(accountId: number) {
  return getDatabase().prepare('SELECT id,provider_message_id,subject,body_text,has_attachments FROM emails WHERE account_id=? ORDER BY id').all(accountId);
}

describe('read-only incremental IMAP archive', () => {
  it('stops collection before opening IDLE when the owner revokes ingestion approval', async () => {
    const { server, account } = await setup(); server.append('INBOX', 'before revocation');
    const { writeContentPolicy } = await import('../security/content-policy.js');
    const codes: string[] = [];
    const collector = startImapCollector(account.id, () => writeContentPolicy(account.id, {}), code => codes.push(code));
    await expect(collector.done).rejects.toThrow('disclosure');
    expect(codes).toEqual(['IMAP_COLLECTOR_POLICY_DENIED']);
    expect(server.commands.some(command => command.verb === 'IDLE')).toBe(false);
    await vi.waitFor(() => expect(server.connections()).toBe(0));
    expect(emails(account.id)).toHaveLength(1);
  });

  it('backfills only the window, resumes bounded pages across restart, and later fetches only new UIDs', async () => {
    const { server, account } = await setup({ pageSize: 1, maxPages: 1 });
    server.append('INBOX', 'outside window', new Date(Date.now() - 60 * 86400_000));
    server.append('INBOX', 'inbox first'); server.append('INBOX', 'inbox second');
    server.append('Sent', 'sent first'); server.append('Sent', 'sent second');
    const first = await syncImapAccount(account.id);
    expect(first.caughtUp).toBe(false); expect(first.messagesAdded).toBe(2);
    const cursor = getFolderCursor(account.id, 'INBOX')!;
    expect(cursor.cursor).toMatchObject({ kind: 'imap', lastUid: 2, backfill: { untilUid: 3 } });
    expect(getAccountById(account.id)?.syncState?.lastSyncAt).toBeUndefined();
    closeDatabase(); await initDatabase(); runMigrations();
    expect(getFolderCursor(account.id, 'INBOX')).toEqual(cursor);
    const next = await syncImapAccount(account.id);
    expect(next.caughtUp).toBe(true); expect(emails(account.id)).toHaveLength(4);
    const fetches = server.commands.filter(c => c.verb === 'UID FETCH').length;
    expect((await syncImapAccount(account.id)).messagesAdded).toBe(0);
    expect(server.commands.filter(c => c.verb === 'UID FETCH')).toHaveLength(fetches);
    // New UIDs with old internal dates are new arrivals and must not be filtered by the initial window.
    server.append('Sent', 'old message newly copied in', new Date(Date.now() - 90 * 86400_000));
    expect((await syncImapAccount(account.id)).messagesAdded).toBe(1);
    expect(emails(account.id)).toHaveLength(5);
    const found = searchEmails({ accountId: account.id, query: '"Synthetic body"', from: 'sender@example.test',
      subject: 'old message newly copied in', hasAttachments: false, labels: ['Sent'],
      dateFrom: '2020-01-01', dateTo: '2099-01-01', limit: 10, offset: 0 });
    expect(found.total).toBe(1); expect(found.items[0].subject).toBe('old message newly copied in');
    const scopedQuery = searchEmailsWithGmailQuery({ accountId: account.id,
      gmailQuery: 'label:Sent from:sender@example.test is:unread', limit: 1, offset: 0 });
    expect(scopedQuery.total).toBe(3); expect(scopedQuery.hasMore).toBe(true);
    expect(scopedQuery.items[0].accountId).toBe(account.id);
    expect(scopedQuery.items[0].labels).toContain('Sent');
    expect(server.commands.filter(c => c.verb === 'UID FETCH').every(c => c.args.includes('BODY.PEEK['))).toBe(true);
    expect(server.commands.some(c => /SELECT|STORE|MOVE|COPY|APPEND|EXPUNGE|CLOSE/.test(c.verb))).toBe(false);
    expect([...server.boxes.values()].flatMap(b => b.messages).every(m => m.flags.length === 0)).toBe(true);
  });

  it('separates folders/accounts, rescans UIDVALIDITY resets and retains the prior provenance', async () => {
    const { server, account } = await setup();
    server.append('INBOX', 'before reset'); server.append('Sent', 'independent same UID');
    await syncImapAccount(account.id);
    const box = server.boxes.get('INBOX')!; box.epoch = 99; box.next = 1; box.messages = [];
    server.append('INBOX', 'after reset');
    expect((await syncImapAccount(account.id)).messagesAdded).toBe(1);
    expect(getFolderCursor(account.id, 'INBOX')?.cursor).toMatchObject({ uidValidity: '99', lastUid: 1 });
    expect(getDatabase().prepare('SELECT epoch,present FROM message_sources WHERE account_id=? AND folder_id=? ORDER BY epoch').all(account.id, 'INBOX'))
      .toEqual([{ epoch: '1', present: 0 }, { epoch: '99', present: 1 }]);
    expect(emails(account.id)).toHaveLength(3);
    const other = await setup(); other.server.append('INBOX', 'different account');
    await syncImapAccount(other.account.id);
    expect(emails(account.id)).toHaveLength(3); expect(emails(other.account.id)).toHaveLength(1);
  });

  it('rolls back every row and the cursor when a page commit fails, then retries safely', async () => {
    const { server, account } = await setup();
    server.append('INBOX', 'first row'); server.append('INBOX', 'reject row');
    getDatabase().exec(`CREATE TRIGGER reject_fixture BEFORE INSERT ON emails WHEN NEW.subject='reject row' BEGIN SELECT RAISE(ABORT,'synthetic failure'); END`);
    await expect(syncImapAccount(account.id)).rejects.toMatchObject({ code: 'PROVIDER_OR_STORAGE_FAILURE' });
    expect(emails(account.id)).toHaveLength(0); expect(getFolderCursor(account.id, 'INBOX')).toBeNull();
    getDatabase().exec('DROP TRIGGER reject_fixture');
    expect((await syncImapAccount(account.id)).messagesAdded).toBe(2);
    expect(emails(account.id)).toHaveLength(2);
  });

  it('preserves the cursor on fetch failure or expunge races and recovers on the next run', async () => {
    const { server, account } = await setup(); server.append('INBOX', 'first');
    await syncImapAccount(account.id); const cursor = getFolderCursor(account.id, 'INBOX');
    const newer = server.append('INBOX', 'later'); server.failNextFetch(newer.uid);
    await expect(syncImapAccount(account.id)).rejects.toThrow('IMAP sync failed');
    expect(getFolderCursor(account.id, 'INBOX')).toEqual(cursor);
    server.removeBeforeFetch(newer.uid);
    await expect(syncImapAccount(account.id)).rejects.toMatchObject({ code: 'MESSAGE_DISAPPEARED' });
    expect(getFolderCursor(account.id, 'INBOX')).toEqual(cursor);
    expect((await syncImapAccount(account.id)).caughtUp).toBe(true);
    expect(emails(account.id)).toHaveLength(1);
  });

  it('rejects oversized messages without skipping them and stores decoded MIME text and metadata', async () => {
    const { server, account, connection } = await setup({ maxMessageBytes: 1024 });
    server.append('INBOX', 'too large', new Date(), rawMessage('too large', 'x'.repeat(2048)));
    await expect(syncImapAccount(account.id)).rejects.toMatchObject({ code: 'MESSAGE_TOO_LARGE' });
    expect(getFolderCursor(account.id, 'INBOX')).toBeNull(); expect(emails(account.id)).toHaveLength(0);
    saveImapProfile(account.id, connection, { maxMessageBytes: 4096 });
    const raw = Buffer.from('From: Sender <sender@example.test>\r\nTo: owner@example.test\r\nSubject: =?UTF-8?B?Q2Fmw6k=?=\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="fixture"\r\n\r\n--fixture\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nHello caf=C3=A9\r\n--fixture\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename="fixture.txt"\r\nContent-Transfer-Encoding: base64\r\n\r\nZml4dHVyZQ==\r\n--fixture--\r\n');
    server.append('Sent', 'mime', new Date(), raw);
    await syncImapAccount(account.id);
    expect(emails(account.id)).toEqual(expect.arrayContaining([expect.objectContaining({ subject: 'Café', body_text: 'Hello café', has_attachments: 1 })]));
    expect(getDatabase().prepare('SELECT filename,size_bytes FROM attachments WHERE email_id IN (SELECT id FROM emails WHERE account_id=?)').all(account.id))
      .toEqual([{ filename: 'fixture.txt', size_bytes: 7 }]);
  });

  it('refuses profile identity changes, inactive accounts, deselected folders and overlapping syncs', async () => {
    const { server, account, connection } = await setup();
    expect(() => saveImapProfile(account.id, { ...connection, user: 'another@example.test' })).toThrow('identity');
    const first = syncImapAccount(account.id);
    await expect(syncImapAccount(account.id)).rejects.toMatchObject({ code: 'SYNC_IN_PROGRESS' }); await first;
    expect(() => saveImapProfile(account.id, { ...connection, host: 'other.example.test' })).toThrow('locked');
    expect(getImapProfile(account.id)?.connection.password).toEqual({ kind: 'env', name: 'TEST_SYNC_PASSWORD' });
    upsertFolder({ accountId: account.id, folderId: 'Sent', displayName: 'Sent', selected: false });
    await expect(syncImapAccount(account.id)).rejects.toMatchObject({ code: 'FOLDER_UNSELECTED' });
    getDatabase().prepare('UPDATE accounts SET is_active=0 WHERE id=?').run(account.id);
    const commands = server.commands.length;
    await expect(syncImapAccount(account.id)).rejects.toMatchObject({ code: 'ACCOUNT_INACTIVE' });
    expect(server.commands).toHaveLength(commands);
  });

  it('returns the correct email row on an upsert replay after an unrelated insert', () => {
    const account = createAccount({ provider: EmailProvider.IMAP, email: `upsert-${++counter}@example.test` });
    const input = { accountId: account.id, providerMessageId: 'first', from: { address: 'sender@example.test' }, to: [], subject: 'first', date: new Date().toISOString() };
    const first = upsertEmail(input); const second = upsertEmail({ ...input, providerMessageId: 'second' });
    expect(second.id).not.toBe(first.id);
    expect(upsertEmail({ ...input, subject: 'updated' })).toMatchObject({ id: first.id, subject: 'updated', providerMessageId: 'first' });
    expect(getEmailByProviderMessageId(account.id, 'first')?.id).toBe(first.id);
    expect(getEmailByProviderMessageId(account.id + 1000, 'first')).toBeNull();
  });

  it('retries a missing required folder with a delay and cancels without creating a cursor', async () => {
    const { server, account } = await setup({ pollingInterval: 1000 });
    server.boxes.delete('Sent');
    const errors: string[] = [];
    const collector = startImapCollector(account.id, () => undefined, code => errors.push(code));
    try {
      await vi.waitFor(() => expect(errors).toEqual(['IMAP_COLLECTOR_RETRY']), { timeout: 1000, interval: 10 });
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(errors).toHaveLength(1); expect(getFolderCursor(account.id, 'INBOX')).toBeNull();
    } finally { await collector.stop(); }
    const abort = new AbortController(); abort.abort();
    await expect(syncImapAccount(account.id, { signal: abort.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(syncImapAccount(account.id, { maxMessages: 0 })).rejects.toMatchObject({ code: 'INVALID_LIMIT' });
  });

  it('continues partial backfill automatically and can stop while blocked in IDLE', async () => {
    const { server, account } = await setup({ pageSize: 1, maxPages: 1, pollingInterval: 10000 });
    server.append('INBOX', 'page one'); server.append('INBOX', 'page two'); server.append('Sent', 'sent page');
    const completed: boolean[] = [];
    const collector = startImapCollector(account.id, result => completed.push(result.caughtUp));
    try {
      await vi.waitFor(() => expect(server.commands.some(c => c.verb === 'IDLE')).toBe(true), { timeout: 2500, interval: 10 });
      expect(completed).toEqual([false, true]); expect(emails(account.id)).toHaveLength(3);
    } finally { await collector.stop(); }
    await vi.waitFor(() => expect(server.connections()).toBe(0), { timeout: 500, interval: 10 });
  });

  it.each([true, false])('collects new mail within the polling interval and stops cleanly (IDLE=%s)', async idle => {
    // Leave room for instrumented TLS round trips on shared CI workers while
    // retaining the assertion against the actual configured polling interval.
    const pollingInterval = 2000;
    const { server, account } = await setup({ pollingInterval }, idle);
    const results: number[] = []; const errors: string[] = [];
    const collector = startImapCollector(account.id, r => results.push(r.messagesAdded), code => errors.push(code));
    try {
      await vi.waitFor(() => expect(results.length).toBeGreaterThan(0), { timeout: 2000, interval: 10 });
      if (idle) await vi.waitFor(() => expect(server.commands.some(c => c.verb === 'IDLE')).toBe(true), { timeout: 1000, interval: 10 });
      await new Promise(resolve => setTimeout(resolve, 500));
      const arrived = Date.now(); server.append('INBOX', 'new during collection');
      await vi.waitFor(() => expect(emails(account.id)).toHaveLength(1), { timeout: pollingInterval, interval: 10 });
      expect(Date.now() - arrived).toBeLessThan(pollingInterval);
      expect(errors).toEqual([]);
    } finally { await collector.stop(); }
    // TCP can deliver an already queued EXAMINE after local close. Wait for the peer to
    // observe closure, then prove there is no connection, further cycle or database write.
    await vi.waitFor(() => expect(server.connections()).toBe(0), { timeout: 500, interval: 10 });
    const count = server.commands.length;
    const cursor = getFolderCursor(account.id, 'INBOX');
    server.append('INBOX', 'after stop');
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(server.commands.slice(count)).toEqual([]);
    expect(getFolderCursor(account.id, 'INBOX')).toEqual(cursor);
    expect(emails(account.id)).toHaveLength(1);
  });
});
