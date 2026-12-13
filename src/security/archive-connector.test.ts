import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { simpleParser } from 'mailparser';
const root = mkdtempSync(join(tmpdir(), 'intentmail-archive-connector-'));
const mask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const effects = vi.hoisted(() => ({ labels: vi.fn(), trash: vi.fn(), createDraft: vi.fn(async () => 'draft-id'), updateDraft: vi.fn(), deleteDraft: vi.fn(), send: vi.fn() }));
vi.mock('../connectors/provider-client.js', () => ({ getProviderClientForAccount: async (id: number) => ({ accountId: id, provider: 'gmail', gmail: { modifyMessageLabels: effects.labels, trashMessage: effects.trash, createDraftMessage: effects.createDraft, updateDraftMessage: effects.updateDraft, deleteDraftMessage: effects.deleteDraft, sendMessage: effects.send } }) }));
const { initDatabase, getDatabase, closeDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { issueAccessGrant, revokeAccessGrant } = await import('./access.js');
const { writeAccessTokenFile } = await import('./credential-file.js');
const { openArchiveConnector } = await import('../agents/archive-connector.js');
const { withConnectorAccess } = await import('./connector-session.js');
const { MockEmailConnector } = await import('../agents/email-connector.js');
let fileA: string; let fileB: string; let ownerFile: string;
function credential(accounts: number[], capabilities: ('read' | 'write' | 'draft' | 'send' | 'ai')[] = ['read']) {
  const issued = issueAccessGrant({ label: 'archive fixture', accountIds: accounts, capabilities });
  const file = join(root, `${issued.grant.id}.token`); writeAccessTokenFile(file, issued.token); return { ...issued, file };
}
beforeAll(async () => {
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected network request'); }));
  await initDatabase(); runMigrations();
  getDatabase().exec(`INSERT INTO accounts(id,provider,backend,email) VALUES
    (1,'gmail','gmail-api','a@example.invalid'),(2,'gmail','gmail-api','b@example.invalid');
    INSERT INTO emails(id,account_id,provider_message_id,thread_id,from_address,to_addresses,subject,body_text,date,flags,labels) VALUES
    (11,1,'a-one','shared','a@example.invalid','[{"address":"recipient@example.invalid"}]','allowed one','allowed body','2026-01-01','','["INBOX"]'),
    (12,1,'a-two','shared','a@example.invalid','[]','allowed two','allowed body','2026-01-02','SEEN,FLAGGED','["INBOX"]'),
    (21,2,'b-one','shared','b@example.invalid','[]','forbidden subject','forbidden body','2026-01-03','','["INBOX"]');
    UPDATE emails SET raw_headers='{"message-id":"<parent@example.invalid>"}',reference_headers='<root@example.invalid>' WHERE id=11;
    INSERT INTO attachments(id,email_id,filename,mime_type,size_bytes) VALUES(111,11,'a.txt','text/plain',3),(121,21,'b.txt','text/plain',9);`);
  fileA = credential([1]).file; fileB = credential([2]).file; ownerFile = credential([1], ['read', 'write', 'draft']).file;
});
afterAll(() => { closeDatabase(); vi.unstubAllGlobals(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });

describe('callbacks over the scoped archive', () => {
  it('returns real IDs and bodies, scopes shared threads, attachments and folder counts before pagination', async () => {
    const connector = await openArchiveConnector({ credentialFile: fileA });
    expect((await connector.getEmails('inbox', 1)).map(e => e.id)).toEqual(['12']);
    expect((await connector.getEmails('INBOX', 1, 1)).map(e => e.id)).toEqual(['11']);
    expect((await connector.search({ query: 'allowed', isRead: false })).map(r => r.email.id)).toEqual(['11']);
    expect((await connector.search({ query: '', isStarred: false })).map(r => r.email.id)).toEqual(['11']);
    expect((await connector.search({ query: '', to: 'recipient@example.invalid' })).map(r => r.email.id)).toEqual(['11']);
    expect((await connector.getEmail('11'))?.attachments.map(a => a.id)).toEqual(['111']);
    expect((await connector.getThread('shared'))?.messages.map(e => e.id)).toEqual(['11', '12']);
    expect(await connector.getFolders()).toEqual(['INBOX']);
    for (const id of ['21', '999', '11junk', '0', '-1']) await expect(connector.getEmail(id)).rejects.toThrow('Access denied');
    await expect(connector.getThread('message:21')).rejects.toThrow('Access denied');
    await expect(connector.search({ query: '', limit: 1001 })).rejects.toThrow();
    expect(JSON.stringify(await connector.search({ query: '' }))).not.toContain('forbidden');
  });
  it('rejects ambiguous selection and keeps simultaneous connections on distinct accounts', async () => {
    const both = credential([1, 2]);
    await expect(openArchiveConnector({ credentialFile: both.file })).rejects.toThrow('Access denied');
    const [a, b] = await Promise.all([openArchiveConnector({ credentialFile: both.file, accountId: 1 }), openArchiveConnector({ credentialFile: fileB })]);
    const [one, two] = await Promise.all([a.getEmails('INBOX'), b.getEmails('INBOX')]);
    expect(one.map(e => e.id)).toEqual(['12', '11']); expect(two.map(e => e.id)).toEqual(['21']);
    await expect(openArchiveConnector({ credentialFile: fileA, accountId: 2 })).rejects.toThrow('Access denied');
  });
  it('denies every read-only mutation and preflights a whole mixed batch before effects', async () => {
    const reader = await openArchiveConnector({ credentialFile: fileA });
    const draft = { to: [{ email: 'recipient@example.invalid' }], subject: 'fixture', body: 'synthetic' };
    for (const operation of [() => reader.applyLabel(['11'], 'tag'), () => reader.removeLabel(['11'], 'tag'),
      () => reader.createLabel('tag'), () => reader.deleteLabel('tag'), () => reader.createDraft(draft),
      () => reader.updateDraft('draft', draft), () => reader.deleteDraft('draft'), () => reader.send(draft),
      () => reader.markAsRead(['11']), () => reader.markAsUnread(['11']), () => reader.star(['11']),
      () => reader.unstar(['11']), () => reader.archive(['11']), () => reader.trash(['11'])]) await expect(operation()).rejects.toThrow('Access denied');
    const writer = await openArchiveConnector({ credentialFile: ownerFile });
    for (const operation of [() => writer.markAsRead(['11', '21']), () => writer.applyLabel(['11', '21'], 'tag')]) await expect(operation()).rejects.toThrow('Access denied');
    expect(effects.labels).not.toHaveBeenCalled(); expect(effects.trash).not.toHaveBeenCalled();
    expect((await writer.getEmail('11'))?.labels).toEqual(['INBOX']);
    await writer.applyLabel(['11'], 'scoped-tag');
    expect((await writer.getEmail('11'))?.labels).toContain('scoped-tag');
    await writer.removeLabel(['11'], 'scoped-tag');
    await writer.markAsRead(['11']); expect((await writer.getEmail('11'))?.isRead).toBe(true);
    expect(effects.labels).toHaveBeenCalledWith('a-one', undefined, ['UNREAD']);
    await writer.markAsUnread(['11']);
  });
  it('saves, updates and deletes provider drafts under explicit draft permission without sending', async () => {
    const writer = await openArchiveConnector({ credentialFile: ownerFile });
    const draft = { to: [{ email: 'recipient@example.invalid' }], cc: [{ email: 'copy@example.invalid' }],
      bcc: [{ email: 'blind@example.invalid' }], subject: 'Résumé — café', body: 'Synthetic body',
      bodyHtml: '<p>Synthetic body</p>', attachments: [{ id: 'part-1', filename: 'fixture.txt', mimeType: 'text/plain', size: 9,
        content: Buffer.from('synthetic').toString('base64') }] };
    expect(await writer.createDraft({ ...draft, from: 'A@example.invalid' })).toBe('draft-id');
    const raw = Buffer.from(effects.createDraft.mock.calls[0][0], 'base64url').toString('utf8');
    expect(raw).toContain('From: a@example.invalid'); expect(raw).toContain('To: recipient@example.invalid');
    expect(raw).toContain('Cc: copy@example.invalid'); expect(raw).toContain('Bcc: blind@example.invalid');
    expect(raw).toContain('Résumé — café'); expect(raw).toContain('filename="fixture.txt"');
    const parsed = await simpleParser(raw);
    expect(parsed.subject).toBe('Résumé — café');
    expect(parsed.attachments[0]?.content.toString()).toBe('synthetic');
    await writer.updateDraft('draft-id', draft); await writer.deleteDraft('draft-id');
    expect(effects.updateDraft).toHaveBeenCalledWith('draft-id', expect.any(String));
    expect(effects.deleteDraft).toHaveBeenCalledWith('draft-id');
    expect(effects.send).not.toHaveBeenCalled();
    await writer.createDraft({ ...draft, replyToMessageId: '11' });
    const replyRaw = Buffer.from(effects.createDraft.mock.calls.at(-1)![0], 'base64url').toString('utf8');
    expect(replyRaw).toContain('In-Reply-To: <parent@example.invalid>');
    expect(replyRaw).toContain('References: <root@example.invalid> <parent@example.invalid>');
    const beforeWrongAccountReply = effects.createDraft.mock.calls.length;
    await expect(writer.createDraft({ ...draft, replyToMessageId: '21' })).rejects.toThrow('Access denied');
    expect(effects.createDraft).toHaveBeenCalledTimes(beforeWrongAccountReply);
    const beforeUnauthorizedAlias = effects.createDraft.mock.calls.length;
    await expect(writer.createDraft({ ...draft, from: 'alias@example.invalid' })).rejects.toThrow('not authorized for this account');
    expect(effects.createDraft).toHaveBeenCalledTimes(beforeUnauthorizedAlias);
    await expect(openArchiveConnector({ credentialFile: fileA, accountId: 2 })).rejects.toThrow('Access denied');
  });

  it('rereads credentials at callback time, rejects revoked in-flight results, and checks AI separately', async () => {
    const grant = credential([1]); const connector = await openArchiveConnector({ credentialFile: grant.file });
    const operation = vi.fn(async () => 'must not run');
    await expect(withConnectorAccess(connector, ['read', 'ai'], operation)).rejects.toThrow('Access denied');
    await expect(withConnectorAccess(new MockEmailConnector(), ['read'], operation)).rejects.toThrow('Access denied');
    expect(operation).not.toHaveBeenCalled();
    await expect(withConnectorAccess(connector, ['read'], async () => { revokeAccessGrant(grant.grant.id); return 'must not escape'; })).rejects.toThrow('Access denied');
    await expect(connector.getEmail('11')).rejects.toThrow('Access denied');
    const rotated = credential([1]); const pinned = await openArchiveConnector({ credentialFile: rotated.file });
    const other = credential([2]); writeFileSync(rotated.file, `${other.token}\n`, { mode: 0o600 });
    await expect(pinned.getEmails('INBOX')).rejects.toThrow('Access denied');
  });
  it('preserves an empty archive and rejects disabled accounts or disconnected clients', async () => {
    getDatabase().exec("INSERT INTO accounts(id,provider,backend,email) VALUES(3,'imap','imap','empty@example.invalid')");
    const empty = await openArchiveConnector({ credentialFile: credential([3]).file });
    expect(await empty.getEmails('INBOX')).toEqual([]); expect(await empty.getFolders()).toEqual([]);
    await empty.disconnect(); expect(await empty.isConnected()).toBe(false); await expect(empty.getEmails('INBOX')).rejects.toThrow('disconnected');
    await empty.connect(); expect(await empty.isConnected()).toBe(true);
    getDatabase().exec('UPDATE accounts SET is_active=0 WHERE id=3');
    await expect(empty.getEmails('INBOX')).rejects.toThrow('Access denied');
  });
});
