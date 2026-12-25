import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { imapServer, testTls, rawMessage } from '../../tests/helpers/imap-server.js';
import { EmailProvider } from '../types/account.js';
vi.mock('mailparser', async importOriginal => {
  const actual = await importOriginal<typeof import('mailparser')>();
  return { ...actual, simpleParser: vi.fn(actual.simpleParser) };
});

const directory = mkdtempSync(join(tmpdir(), 'intentmail-imap-sync-'));
const oldMask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(directory, 'mail.db');
process.env.TEST_SYNC_PASSWORD = 'synthetic-password';
const { approveFixtureAccount } = await import('../../tests/helpers/account-permissions.js');
const { resumeAccountSync, getSyncSchedule } = await import('../sync/schedule.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../storage/database.js');
const { listSyncFailures, retrySyncItem } = await import('../sync/quarantine.js');
const { runMigrations } = await import('../storage/migrations.js');
const { accountHealth } = await import('../sync/health.js');
const { createAccount, getAccountById } = await import('../storage/services/account-storage.js');
const { saveImapProfile, getImapProfile } = await import('../storage/services/imap-profile.js');
const { syncImapAccount, syncImapSession } = await import('./imap-sync.js');
const { connectImapSession } = await import('./imap-session.js');
const { getFolderCursor, upsertFolder } = await import('../storage/services/folder-state.js');
const { listSourceArchives, readOriginal, readArchivePart } = await import('../storage/services/source-archive.js');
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

// TLS IMAP fixtures exercise full sync turns and can exceed the global five-second
// budget when this suite runs beside native SQLite/DuckDB tests on shared hosts.
describe('read-only incremental IMAP archive', { timeout: 30_000 }, () => {
  it.each([
    { shape: 'direct delivery', routes: ['direct'], reason: null },
    { shape: 'single forward', routes: ['forward'], reason: null },
    { shape: 'double delivery', routes: ['direct', 'forward'], reason: 'message-id-and-content' },
    { shape: 'two folder views', routes: ['direct', 'second-folder'], reason: 'identical-original' },
    { shape: 'colliding Message-ID', routes: ['direct', 'conflict'], reason: null },
    { shape: 'missing Message-ID', routes: ['anonymous', 'anonymous'], reason: 'identical-original' },
  ])('preserves $shape across two IMAP cursor replays', async ({ shape, routes, reason }) => {
    const { getMessageGroup, setMessageGrouping } = await import('../storage/services/message-groups.js');
    const { listMessageSources } = await import('../storage/services/folder-state.js');
    const { server, account } = await setup();
    const originals = routes.map(route => {
      const folderId = route === 'second-folder' ? 'Sent' : 'INBOX';
      const headers = [
        'From: sender@example.invalid', 'Subject: Synthetic delivery',
        'Date: Mon, 07 Dec 2026 10:00:00 +0000', 'Content-Type: text/plain',
      ];
      if (route !== 'anonymous') headers.push('Message-ID: <delivery@example.invalid>');
      if (route === 'forward') headers.push('X-Forwarded-To: archive@example.invalid');
      const body = route === 'conflict' ? 'conflicting original' : 'synthetic';
      const bytes = Buffer.from([...headers, '', body].join('\r\n'));
      const { uid } = server.append(folderId, 'Synthetic delivery', new Date(), bytes);
      return { folderId, remoteId: String(uid), bytes };
    });
    expect(await syncImapAccount(account.id)).toMatchObject({ caughtUp: true, messagesAdded: routes.length });
    const ids = () => (emails(account.id) as { id: number }[]).map(row => row.id);
    const initialIds = ids();
    expect(initialIds).toHaveLength(routes.length);
    const initialSources = listSourceArchives(account.id).items;
    function verifyArchive() {
      expect(ids()).toEqual(initialIds);
      const sources = listSourceArchives(account.id).items;
      expect(sources).toHaveLength(originals.length);
      expect(sources.map(s => s.id)).toEqual(initialSources.map(s => s.id));
      const memberships = initialIds.flatMap(id => listMessageSources(account.id, id).filter(row => row.present));
      expect(memberships).toHaveLength(originals.length);
      for (const { folderId, remoteId, bytes } of originals) {
        const source = sources.find(row => row.folderId === folderId && row.remoteId === remoteId)!;
        expect(readOriginal(account.id, source.id)).toEqual(bytes);
        expect(memberships).toContainEqual(expect.objectContaining({ folderId, remoteId, epoch: source.epoch }));
      }
      for (const id of initialIds) {
        const group = getMessageGroup(id, 'duplicates');
        expect(group.memberIds).toEqual(reason ? initialIds : [id]);
        expect(group.links.map(link => link.reason)).toEqual(reason ? [reason] : []);
        if (shape === 'colliding Message-ID') {
          expect(group.warnings).toContainEqual({ emailId: id, codes: ['CONFLICTING_MESSAGE_ID'] });
        }
      }
    }
    verifyArchive();
    for (let replay = 0; replay < 2; replay++) {
      // Simulate loss of local progress while retaining all committed originals.
      getDatabase().prepare('DELETE FROM sync_cursors WHERE account_id=?').run(account.id);
      getDatabase().prepare('DELETE FROM imap_sync_jobs WHERE account_id=?').run(account.id);
      expect(await syncImapAccount(account.id)).toMatchObject({ caughtUp: true, messagesAdded: 0, messagesDeleted: 0 });
      for (const folder of new Set(originals.map(item => item.folderId))) {
        const lastUid = originals.filter(item => item.folderId === folder).length;
        expect(getFolderCursor(account.id, folder)?.cursor).toMatchObject({ lastUid });
      }
      verifyArchive();
    }
    const commands = server.commands.length;
    setMessageGrouping(initialIds[0], { expectedRevision: 0, duplicatesEnabled: false, threadsEnabled: true });
    expect(getMessageGroup(initialIds[0], 'duplicates').memberIds).toEqual([initialIds[0]]);
    setMessageGrouping(initialIds[0], { expectedRevision: 1, duplicatesEnabled: true, threadsEnabled: true });
    verifyArchive();
    expect(server.commands).toHaveLength(commands);
    expect(server.commands.some(c => /SELECT|STORE|MOVE|COPY|APPEND|EXPUNGE|CLOSE/.test(c.verb))).toBe(false);
  });

  it('advances over a purged UID after cursor reset while retaining the provider copy and unrelated mail', async () => {
    const { purgeFixtureArchive } = await import('../../tests/helpers/archive-purge.js');
    const { server, account } = await setup(); server.append('INBOX', 'purged'); server.append('INBOX', 'retained');
    await syncImapAccount(account.id);
    const selected = getDatabase().prepare("SELECT id FROM emails WHERE account_id=? AND subject='purged'").get(account.id) as { id: number };
    const count = server.commands.length; await purgeFixtureArchive(account.id, { emailIds: [selected.id] });
    expect(server.commands).toHaveLength(count);
    getDatabase().prepare('DELETE FROM sync_cursors WHERE account_id=?').run(account.id);
    getDatabase().prepare('DELETE FROM imap_sync_jobs WHERE account_id=?').run(account.id);
    expect(await syncImapAccount(account.id)).toMatchObject({ caughtUp: true, messagesAdded: 0, messagesDeleted: 0 });
    expect(emails(account.id).map(e => (e as { subject: string }).subject)).toEqual(['retained']);
    expect(getFolderCursor(account.id, 'INBOX')!.cursor).toMatchObject({ lastUid: 2 });
    expect(listSourceArchives(account.id).items).toHaveLength(1); expect(listSyncFailures(account.id).items).toEqual([]);
    expect(server.commands.slice(count).some(c => c.verb === 'FETCH' && /^1\s/.test(c.args))).toBe(false);
  });

  it('can purge a failed unbound MIME source and continue beyond its blocked UID', async () => {
    const { purgeFixtureArchive } = await import('../../tests/helpers/archive-purge.js');
    const { server, account } = await setup(); server.append('INBOX', 'failed original');
    const parser = await import('mailparser'); vi.mocked(parser.simpleParser).mockRejectedValueOnce(new Error('synthetic parse failure'));
    expect((await syncImapAccount(account.id)).caughtUp).toBe(false);
    const source = listSourceArchives(account.id).items[0]; expect(source.parseStatus).toBe('failed');
    await purgeFixtureArchive(account.id, { sourceIds: [source.id] });
    expect(await syncImapAccount(account.id)).toMatchObject({ caughtUp: true, messagesAdded: 0, messagesDeleted: 0 });
    expect(emails(account.id)).toEqual([]); expect(listSourceArchives(account.id).items).toEqual([]);
    expect(listSyncFailures(account.id).items).toEqual([]);
    expect(getFolderCursor(account.id, 'INBOX')!.cursor).toMatchObject({ lastUid: 1 });
  });
  it('fills pre-preservation rows during bounded reconciliation without moving the UID anchor or duplicating mail', async () => {
    const { server, account } = await setup(); server.append('INBOX', 'one'); server.append('INBOX', 'two');
    await syncImapAccount(account.id); const before = getFolderCursor(account.id, 'INBOX')!;
    getDatabase().prepare('DELETE FROM archive_sources WHERE account_id=?').run(account.id);
    closeDatabase(); await initDatabase();
    expect(await syncImapAccount(account.id, { maxMessages: 1 })).toMatchObject({ caughtUp: false, messagesAdded: 0, messagesProcessed: 1 });
    expect(accountHealth(account.id)).toMatchObject({ coverage: { state: 'partial' }, sync: { lastAttempt: { outcome: 'partial' } } });
    expect(listSourceArchives(account.id).items).toHaveLength(1);
    expect(await syncImapAccount(account.id)).toMatchObject({ caughtUp: true, messagesAdded: 0 });
    expect(accountHealth(account.id)).toMatchObject({ coverage: { state: 'complete' }, sync: { lastAttempt: { outcome: 'complete' }, lastDurableSuccessAt: expect.any(Number) } });
    expect(listSourceArchives(account.id).items).toHaveLength(2); expect(emails(account.id)).toHaveLength(2);
    expect(getFolderCursor(account.id, 'INBOX')!.cursor).toMatchObject({ lastUid: (before.cursor as { lastUid: number }).lastUid });
  });
  it('preserves exact nested MIME, Unicode, binary attachments and a message with no body', async () => {
    const { server, account } = await setup();
    const binary = Buffer.from([0, 255, 1, 128, 13, 10, 0]);
    const original = Buffer.from('From: sender@example.test\r\nSubject: =?UTF-8?B?Q2Fmw6k=?=\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=outer\r\n\r\n' +
      '--outer\r\nContent-Type: multipart/alternative; boundary=inner\r\n\r\n--inner\r\nContent-Type: text/plain; charset=utf-8\r\n\r\ncafé\r\n--inner\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<b>café</b>\r\n--inner--\r\n' +
      '--outer\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="../../binary.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\n' + binary.toString('base64') + '\r\n--outer--\r\n');
    const empty = Buffer.from('Subject: no body\r\n\r\n');
    server.append('INBOX', 'nested', new Date(), original); server.append('INBOX', 'empty', new Date(), empty);
    expect((await syncImapAccount(account.id)).caughtUp).toBe(true);
    const sources = listSourceArchives(account.id).items;
    expect(sources).toHaveLength(2);
    expect(readOriginal(account.id, sources[0].id)).toEqual(original);
    expect(readOriginal(account.id, sources[1].id)).toEqual(empty);
    expect(sources[0]).toMatchObject({ parseStatus: 'parsed', availability: 'available', provenance: 'provider-original' });
    expect(readArchivePart(account.id, sources[0].id, sources[0].parts[0].partId)).toEqual(binary);
    const { issueAccessGrant, withAccessToken } = await import('../security/access.js');
    const { mailGetAttachmentTool } = await import('../mcp/tools/mail-get-attachment.js');
    const { mailListAttachmentsTool } = await import('../mcp/tools/mail-list-attachments.js');
    const emailId = (getDatabase().prepare("SELECT id FROM emails WHERE account_id=? AND subject='Café'").get(account.id) as { id: number }).id;
    const grant = issueAccessGrant({ label: 'offline attachment reader', accountIds: [account.id], capabilities: ['read'] });
    const commandCount = server.commands.length;
    await withAccessToken(grant.token, async () => {
      const listing = JSON.parse((await mailListAttachmentsTool.handler({ emailId })).content[0].text);
      expect(listing.success).toBe(true);
      const read = JSON.parse((await mailGetAttachmentTool.handler({ emailId, attachmentId: sources[0].parts[0].partId })).content[0].text);
      expect(read.success).toBe(true); expect(Buffer.from(read.content, 'base64')).toEqual(binary);
    });
    expect(server.commands).toHaveLength(commandCount);
    closeDatabase(); await initDatabase();
    expect(readOriginal(account.id, sources[0].id)).toEqual(original);
    await syncImapAccount(account.id); expect(listSourceArchives(account.id).items).toHaveLength(2);
  }, 15000); // Two TLS syncs, cold tool imports, blob fsync and restart under coverage.

  it('keeps raw bytes and a safe diagnostic when MIME parsing fails, then binds an explicit retry', async () => {
    const { server, account } = await setup(); const original = rawMessage('parse failure fixture');
    server.append('INBOX', 'parse failure fixture', new Date(), original);
    const parser = await import('mailparser');
    vi.mocked(parser.simpleParser).mockRejectedValueOnce(new Error('CANARY sensitive parser body'));
    const result = await syncImapAccount(account.id);
    expect(result.caughtUp).toBe(false); expect(getFolderCursor(account.id, 'INBOX')).toBeNull();
    const stored = listSourceArchives(account.id).items[0];
    expect(stored).toMatchObject({ parseStatus: 'failed', diagnostic: 'MIME_PARSE_FAILED', availability: 'available' });
    expect(JSON.stringify(stored)).not.toContain('CANARY'); expect(readOriginal(account.id, stored.id)).toEqual(original);
    retrySyncItem(account.id, listSyncFailures(account.id).items[0].id);
    await syncImapAccount(account.id);
    expect(listSourceArchives(account.id).items).toEqual([expect.objectContaining({ id: stored.id, parseStatus: 'parsed', diagnostic: null })]);
  });

  it('persists a real TLS login rejection, isolates healthy accounts and resumes on profile repair', async () => {
    const broken = await setup(); const healthy = await setup();
    broken.server.rejectLogin(); healthy.server.append('INBOX', 'healthy during authentication failure');
    await expect(syncImapAccount(broken.account.id)).rejects.toMatchObject({ code: 'IMAP_AUTH_REQUIRED' });
    expect(getSyncSchedule(broken.account.id)).toMatchObject({ status: 'blocked', failureCode: 'AUTH_REQUIRED' });
    const count = broken.server.commands.length;
    closeDatabase(); await initDatabase();
    await expect(syncImapAccount(broken.account.id)).rejects.toMatchObject({ code: 'SYNC_BLOCKED' });
    expect(broken.server.commands).toHaveLength(count);
    expect((await syncImapAccount(healthy.account.id)).messagesAdded).toBe(1);
    broken.server.rejectLogin(false);
    // Saving a repaired profile increments its durable configuration revision.
    saveImapProfile(broken.account.id, broken.connection, { pageSize: 25 });
    expect((await syncImapAccount(broken.account.id)).caughtUp).toBe(true);
    expect(JSON.stringify(getSyncSchedule(broken.account.id))).not.toContain('CANARY');
  });

  it('requires explicit resume after repairing an external IMAP secret in place', async () => {
    const { server, account, connection } = await setup();
    const name = 'INTENTMAIL_SYNTHETIC_REPAIRED_SECRET'; delete process.env[name];
    saveImapProfile(account.id, { ...connection, password: { kind: 'env', name } });
    await expect(syncImapAccount(account.id)).rejects.toMatchObject({ code: 'SECRET_UNAVAILABLE' });
    expect(server.commands).toHaveLength(0);
    process.env[name] = 'synthetic-repaired';
    try {
      await expect(syncImapAccount(account.id)).rejects.toMatchObject({ code: 'SYNC_BLOCKED' });
      resumeAccountSync(account.id);
      expect((await syncImapAccount(account.id)).caughtUp).toBe(true);
    } finally { delete process.env[name]; }
  });

  it('discovers localized, nested and nonselectable folders and reports explicit exclusions', async () => {
    const { server, account } = await setup({ folderSelection: { exclude: ['Junk'] } });
    server.boxes.delete('Sent');
    for (const [name, extra] of [['Gesendet', { specialUse: '\\Sent' }], ['Projects/Work', {}], ['Junk', {}], ['Container', { flags: ['\\Noselect'] }]] as const) {
      server.boxes.set(name, { epoch: 10, next: 1, messages: [], ...extra });
      if (name !== 'Container') server.append(name, name);
    }
    const result = await syncImapAccount(account.id);
    expect(result.caughtUp).toBe(true); expect(result.messagesAdded).toBe(2);
    expect(result.coverage).toEqual(expect.arrayContaining([
      expect.objectContaining({ folderId: 'Gesendet', status: 'complete' }),
      expect.objectContaining({ folderId: 'Projects/Work', status: 'complete' }),
      expect.objectContaining({ folderId: 'Junk', status: 'excluded', reason: 'NOT_SELECTED' }),
      expect.objectContaining({ folderId: 'Container', status: 'excluded', reason: 'NOT_SELECTABLE' }),
    ]));
    expect(getDatabase().prepare('SELECT role FROM mail_folders WHERE account_id=? AND folder_id=?').get(account.id, 'Gesendet')).toEqual({ role: 'sent' });
    expect(server.commands.filter(c => c.verb === 'EXAMINE').some(c => /Junk|Container/.test(c.args))).toBe(false);
  });

  it('reconciles flags, custom keywords and expunges without refetching bodies or deleting archive rows', async () => {
    const { server, account } = await setup();
    const one = server.append('INBOX', 'keep'); const two = server.append('INBOX', 'deleted');
    await syncImapAccount(account.id);
    const before = server.commands.length;
    one.flags = ['\\Seen', '\\Flagged', 'ProjectBlue'];
    server.boxes.get('INBOX')!.messages = [one];
    const result = await syncImapAccount(account.id);
    expect(result).toMatchObject({ caughtUp: true, messagesAdded: 0, messagesDeleted: 1, flagsChanged: 1 });
    expect(emails(account.id)).toHaveLength(2);
    const local = getDatabase().prepare('SELECT flags FROM emails WHERE account_id=? AND subject=?').get(account.id, 'keep') as { flags: string };
    expect(local.flags.split(',').sort()).toEqual(['FLAGGED', 'SEEN']);
    expect(getDatabase().prepare('SELECT remote_id,present,provider_flags FROM message_sources WHERE account_id=? ORDER BY remote_id').all(account.id))
      .toEqual([{ remote_id: String(one.uid), present: 1, provider_flags: JSON.stringify([...one.flags].sort()) }, { remote_id: String(two.uid), present: 0, provider_flags: '[]' }]);
    expect(server.commands.slice(before).some(c => c.args.includes('BODY.PEEK['))).toBe(false);
    expect(one.flags).toEqual(['\\Seen', '\\Flagged', 'ProjectBlue']);
  });

  it('keeps renamed folder provenance and includes newly discovered folders in the next cycle', async () => {
    const { server, account } = await setup();
    server.boxes.set('Projects/Old', { epoch: 9, next: 1, messages: [] }); server.append('Projects/Old', 'same original');
    await syncImapAccount(account.id);
    server.boxes.set('Projects/New', server.boxes.get('Projects/Old')!); server.boxes.delete('Projects/Old');
    const result = await syncImapAccount(account.id);
    expect(result.coverage).toContainEqual(expect.objectContaining({ folderId: 'Projects/Old', status: 'missing' }));
    expect(result.coverage).toContainEqual(expect.objectContaining({ folderId: 'Projects/New', status: 'complete' }));
    expect(getDatabase().prepare('SELECT folder_id,present FROM message_sources WHERE account_id=? ORDER BY folder_id').all(account.id))
      .toEqual([{ folder_id: 'Projects/New', present: 1 }, { folder_id: 'Projects/Old', present: 0 }]);
    expect(emails(account.id)).toHaveLength(2); // Separate source identities; logical duplicate grouping belongs to m2h.
  });

  it('reports failed folders, continues healthy folders and retries failures without claiming a complete cycle', async () => {
    const { server, account } = await setup();
    server.boxes.get('INBOX')!.deny = true; server.append('Sent', 'healthy');
    const result = await syncImapAccount(account.id);
    expect(result.caughtUp).toBe(false); expect(result.messagesAdded).toBe(1);
    expect(result.coverage).toContainEqual(expect.objectContaining({ folderId: 'INBOX', status: 'failed' }));
    expect(result.coverage).toContainEqual(expect.objectContaining({ folderId: 'Sent', status: 'complete' }));
    expect(getAccountById(account.id)?.syncState?.lastSyncAt).toBeUndefined();
    server.boxes.get('INBOX')!.deny = false; resumeAccountSync(account.id);
    expect((await syncImapAccount(account.id)).caughtUp).toBe(true);
  });

  it('atomically rolls back flag/presence changes on a metadata commit failure', async () => {
    const { server, account } = await setup(); const one = server.append('INBOX', 'metadata rollback');
    await syncImapAccount(account.id); const before = getFolderCursor(account.id, 'INBOX');
    one.flags = ['\\Seen'];
    getDatabase().exec(`CREATE TRIGGER reject_metadata BEFORE UPDATE OF flags ON emails WHEN NEW.subject='metadata rollback' BEGIN SELECT RAISE(ABORT,'synthetic failure'); END`);
    expect((await syncImapAccount(account.id)).caughtUp).toBe(false);
    expect(getFolderCursor(account.id, 'INBOX')).toEqual(before);
    expect(getDatabase().prepare('SELECT provider_flags FROM message_sources WHERE account_id=?').get(account.id)).toEqual({ provider_flags: '[]' });
    getDatabase().exec('DROP TRIGGER reject_metadata'); resumeAccountSync(account.id);
    expect((await syncImapAccount(account.id)).flagsChanged).toBe(1);
  });

  it('rejects stale collectors rather than combining their page with a peer revision', async () => {
    const { server, account } = await setup(); server.append('INBOX', 'one identity');
    const profile = getImapProfile(account.id)!;
    const a = await connectImapSession(profile.connection); const b = await connectImapSession(profile.connection);
    const fetch = a.fetchOne.bind(a);
    vi.spyOn(a, 'fetchOne').mockImplementationOnce(async (...args) => {
      const result = await fetch(...args);
      getDatabase().prepare('UPDATE sync_schedule SET expires_at=0 WHERE account_id=?').run(account.id);
      await syncImapSession(b, profile); return result;
    });
    try {
      await expect(syncImapSession(a, profile)).rejects.toMatchObject({ code: 'SYNC_LEASE_LOST' });
      expect(emails(account.id)).toHaveLength(1);
      expect((await syncImapSession(b, profile)).caughtUp).toBe(true);
    } finally { a.close(); b.close(); }
  });

  it('rechecks ingestion approval after an awaited body fetch', async () => {
    const { server, account } = await setup(); server.append('INBOX', 'revoked');
    const profile = getImapProfile(account.id)!; const client = await connectImapSession(profile.connection);
    const fetch = client.fetchOne.bind(client); const { writeContentPolicy } = await import('../security/content-policy.js');
    vi.spyOn(client, 'fetchOne').mockImplementationOnce(async (...args) => { const record = await fetch(...args); writeContentPolicy(account.id, {}); return record; });
    try { await expect(syncImapSession(client, profile)).rejects.toThrow('disclosure'); expect(emails(account.id)).toHaveLength(0); }
    finally { client.close(); }
  });
  it('cancels an in-flight IMAP body fetch, closes the connection and retains the cursor', async () => {
    const { server, account } = await setup(); server.append('INBOX', 'cancelled body');
    const profile = getImapProfile(account.id)!; const client = await connectImapSession(profile.connection);
    const controller = new AbortController(); const fetch = client.fetchOne.bind(client);
    vi.spyOn(client, 'fetchOne').mockImplementationOnce(async (...args) => {
      const value = await fetch(...args); controller.abort(); return value;
    });
    try {
      await expect(syncImapSession(client, profile, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() => expect(server.connections()).toBe(0), { timeout: 1000 });
      expect(emails(account.id)).toHaveLength(0); expect(getFolderCursor(account.id, 'INBOX')).toBeNull();
      expect(await syncImapAccount(account.id)).toMatchObject({ caughtUp: true, messagesAdded: 1 });
    } finally { client.close(); }
  });

  it('changes explicit selection during a partial cycle without discarding archived content', async () => {
    const { server, account, connection } = await setup({ maxPages: 1, pageSize: 1 });
    server.append('INBOX', 'retained'); server.append('INBOX', 'later'); server.append('Sent', 'selected instead');
    expect((await syncImapAccount(account.id)).caughtUp).toBe(false);
    saveImapProfile(account.id, connection, { maxPages: 1, pageSize: 1, folderSelection: { include: ['Sent'] } });
    const result = await syncImapAccount(account.id);
    expect(result.caughtUp).toBe(true); expect(emails(account.id)).toHaveLength(2);
    expect(result.coverage).toContainEqual(expect.objectContaining({ folderId: 'INBOX', status: 'excluded' }));
  });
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
    expect(first.caughtUp).toBe(false); expect(first.messagesAdded).toBe(1);
    const cursor = getFolderCursor(account.id, 'INBOX')!;
    expect(cursor.cursor).toMatchObject({ kind: 'imap', lastUid: 2, backfill: { untilUid: 3 } });
    expect(getAccountById(account.id)?.syncState?.lastSyncAt).toBeUndefined();
    closeDatabase(); await initDatabase(); runMigrations();
    expect(getFolderCursor(account.id, 'INBOX')).toEqual(cursor);
    let next = await syncImapAccount(account.id);
    for (let i = 0; i < 10 && !next.caughtUp; i++) next = await syncImapAccount(account.id);
    expect(next.caughtUp).toBe(true); expect(emails(account.id)).toHaveLength(4);
    const fetches = server.commands.filter(c => c.verb === 'UID FETCH' && c.args.includes('BODY.PEEK[')).length;
    expect((await syncImapAccount(account.id)).messagesAdded).toBe(0);
    expect(server.commands.filter(c => c.verb === 'UID FETCH' && c.args.includes('BODY.PEEK['))).toHaveLength(fetches);
    // New UIDs with old internal dates are new arrivals and must not be filtered by the initial window.
    server.append('Sent', 'old message newly copied in', new Date(Date.now() - 90 * 86400_000));
    let added = 0; let cycle;
    do { cycle = await syncImapAccount(account.id); added += cycle.messagesAdded; } while (!cycle.caughtUp);
    expect(added).toBe(1); expect(emails(account.id)).toHaveLength(5);
    const found = searchEmails({ accountId: account.id, query: '"Synthetic body"', from: 'sender@example.test',
      subject: 'old message newly copied in', hasAttachments: false, labels: ['Sent'],
      dateFrom: '2020-01-01', dateTo: '2099-01-01', limit: 10, offset: 0 });
    expect(found.total).toBe(1); expect(found.items[0].subject).toBe('old message newly copied in');
    const scopedQuery = searchEmailsWithGmailQuery({ accountId: account.id,
      gmailQuery: 'label:Sent from:sender@example.test is:unread', limit: 1, offset: 0 });
    expect(scopedQuery.total).toBe(3); expect(scopedQuery.hasMore).toBe(true);
    expect(scopedQuery.items[0].accountId).toBe(account.id);
    expect(scopedQuery.items[0].labels).toContain('Sent');
    expect(server.commands.filter(c => c.verb === 'UID FETCH' && c.args.includes('BODY.PEEK[')).every(c => c.args.includes('BODY.PEEK['))).toBe(true);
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
    expect((await syncImapAccount(account.id)).coverage).toContainEqual(expect.objectContaining({ folderId: 'INBOX', status: 'failed', reason: 'PROVIDER_OR_STORAGE_FAILURE' }));
    expect(emails(account.id)).toHaveLength(0); expect(getFolderCursor(account.id, 'INBOX')).toBeNull();
    getDatabase().exec('DROP TRIGGER reject_fixture'); resumeAccountSync(account.id);
    expect((await syncImapAccount(account.id)).messagesAdded).toBe(2);
    expect(emails(account.id)).toHaveLength(2);
  });

  it('preserves the cursor on fetch failure or expunge races and recovers on the next run', async () => {
    const { server, account } = await setup(); server.append('INBOX', 'first');
    await syncImapAccount(account.id); const cursor = getFolderCursor(account.id, 'INBOX');
    const newer = server.append('INBOX', 'later'); server.failNextFetch(newer.uid);
    expect((await syncImapAccount(account.id)).coverage).toContainEqual(expect.objectContaining({ folderId: 'INBOX', status: 'failed' }));
    expect(getFolderCursor(account.id, 'INBOX')).toEqual(cursor);
    server.removeBeforeFetch(newer.uid); resumeAccountSync(account.id);
    expect((await syncImapAccount(account.id)).coverage).toContainEqual(expect.objectContaining({ reason: 'MESSAGE_DISAPPEARED' }));
    expect(getFolderCursor(account.id, 'INBOX')).toEqual(cursor);
    resumeAccountSync(account.id);
    expect((await syncImapAccount(account.id)).caughtUp).toBe(true);
    expect(emails(account.id)).toHaveLength(1);
  });

  it('keeps poison messages visible, continues healthy folders and resolves deleted or replaced UIDs on explicit retry', async () => {
    const { server, account } = await setup({ maxMessageBytes: 1024 });
    server.append('INBOX', 'too large', new Date(), rawMessage('too large', 'x'.repeat(2048)));
    server.append('Sent', 'healthy');
    expect(await syncImapAccount(account.id)).toMatchObject({ caughtUp: false, messagesAdded: 1 });
    const first = listSyncFailures(account.id).items[0]; expect(first).toMatchObject({ remoteId: '1', status: 'blocked' });
    const count = server.commands.length; resumeAccountSync(account.id);
    expect((await syncImapAccount(account.id)).coverage).toContainEqual(expect.objectContaining({ folderId: 'INBOX', reason: 'SYNC_ITEM_QUARANTINED' }));
    expect(server.commands.slice(count).some(c => c.args.includes('BODY.PEEK['))).toBe(false);
    closeDatabase(); await initDatabase();
    server.boxes.get('INBOX')!.messages = []; retrySyncItem(account.id, first.id);
    expect((await syncImapAccount(account.id)).caughtUp).toBe(true);
    expect(listSyncFailures(account.id, { includeResolved: true }).items[0]).toMatchObject({ resolution: 'absent' });
    server.append('INBOX', 'too large again', new Date(), rawMessage('too large again', 'x'.repeat(2048)));
    await syncImapAccount(account.id);
    const second = listSyncFailures(account.id).items[0];
    const box = server.boxes.get('INBOX')!; box.epoch++; box.next = 1; box.messages = []; server.append('INBOX', 'new epoch');
    retrySyncItem(account.id, second.id);
    expect((await syncImapAccount(account.id)).caughtUp).toBe(true);
    expect(listSyncFailures(account.id, { includeResolved: true }).items.find(i => i.id === second.id)).toMatchObject({ resolution: 'superseded' });
    expect(emails(account.id)).toEqual(expect.arrayContaining([expect.objectContaining({ subject: 'new epoch' })]));
  });

  it('requires an explicit retry to acknowledge a failed source in a removed folder', async () => {
    const { server, account } = await setup({ maxMessageBytes: 1024 });
    server.append('Sent', 'too large', new Date(), rawMessage('too large', 'x'.repeat(2048)));
    await syncImapAccount(account.id);
    const failure = listSyncFailures(account.id).items[0];
    server.boxes.delete('Sent'); resumeAccountSync(account.id);
    const results: boolean[] = [];
    const collector = startImapCollector(account.id, result => results.push(result.caughtUp));
    try {
      await vi.waitFor(() => expect(results).toEqual([false]), { timeout: 1000, interval: 10 });
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(results).toEqual([false]); // Quarantine cannot enter the 10 ms partial-backfill loop.
    } finally { await collector.stop(); }
    retrySyncItem(account.id, failure.id);
    expect((await syncImapAccount(account.id)).caughtUp).toBe(true);
    expect(listSyncFailures(account.id, { includeResolved: true }).items[0]).toMatchObject({ resolution: 'superseded' });
  });

  it('rejects oversized messages without skipping them and stores decoded MIME text and metadata', async () => {
    const { server, account, connection } = await setup({ maxMessageBytes: 1024 });
    server.append('INBOX', 'too large', new Date(), rawMessage('too large', 'x'.repeat(2048)));
    expect((await syncImapAccount(account.id)).coverage).toContainEqual(expect.objectContaining({ reason: 'MESSAGE_TOO_LARGE' }));
    expect(getFolderCursor(account.id, 'INBOX')).toBeNull(); expect(emails(account.id)).toHaveLength(0);
    saveImapProfile(account.id, connection, { maxMessageBytes: 4096 });
    retrySyncItem(account.id, listSyncFailures(account.id).items[0].id);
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
    expect((await syncImapAccount(account.id)).coverage).toContainEqual(expect.objectContaining({ folderId: 'Sent', status: 'excluded' }));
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

  it('retries a missing explicitly selected folder with a delay and cancels without creating a cursor', async () => {
    const { server, account } = await setup({ pollingInterval: 1000, folderSelection: { include: ['Sent'] } });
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
      expect(completed).toEqual([false, false, true]); expect(emails(account.id)).toHaveLength(3);
    } finally { await collector.stop(); }
    await vi.waitFor(() => expect(server.connections()).toBe(0), { timeout: 500, interval: 10 });
  });
  it('falls back to polling when other processes occupy every IDLE slot', async () => {
    const { acquireIdleLease, releaseIdleLease } = await import('../sync/idle-lease.js');
    const held = [0, 1, 2].map(i => acquireIdleLease(createAccount({ provider: EmailProvider.IMAP, email: `idle-slot-${i}@example.invalid` }).id)!);
    const { server, account } = await setup({ pollingInterval: 1000 }, true);
    const completed: number[] = [];
    const collector = startImapCollector(account.id, r => completed.push(r.messagesAdded));
    try {
      await vi.waitFor(() => expect(completed.length).toBeGreaterThan(0), { timeout: 2000 });
      server.append('INBOX', 'arrived without idle');
      await vi.waitFor(() => expect(emails(account.id)).toHaveLength(1), { timeout: 2500 });
      expect(server.commands.some(c => c.verb === 'IDLE')).toBe(false);
    } finally { await collector.stop(); held.forEach(lease => releaseIdleLease(lease)); }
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
