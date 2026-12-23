import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { simpleParser } from 'mailparser';
const root = mkdtempSync(join(tmpdir(), 'intentmail-archive-connector-'));
const mask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const effects = vi.hoisted(() => ({ labels: vi.fn(), trash: vi.fn(), snapshot: vi.fn(), revision:vi.fn(), createDraft: vi.fn(async () => 'draft-id'), updateDraft: vi.fn(), deleteDraft: vi.fn(), send: vi.fn(), outlookReply: vi.fn(async () => ({ id: 'outlook-reply-draft' })) }));
vi.mock('../connectors/provider-client.js', () => ({ getProviderClientForAccount: async (id: number) => id === 4
  ? ({ accountId: id, provider: 'outlook', outlook: { createReplyDraftMessage: effects.outlookReply } })
  : ({ accountId: id, provider: 'gmail', gmail: { verifiedDraftAlias: async (email: string) => {
    if (email !== 'verified@example.invalid') throw new Error('Draft From identity is not authorized for this account');
    return email;
  }, getDraftRevision:effects.revision, getDraftSnapshot: effects.snapshot, modifyMessageLabels: effects.labels, trashMessage: effects.trash, createDraftMessage: effects.createDraft, updateDraftMessage: effects.updateDraft, deleteDraftMessage: effects.deleteDraft, sendMessage: effects.send } }) }));
const { initDatabase, getDatabase, closeDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { issueAccessGrant, revokeAccessGrant } = await import('./access.js');
const { writeAccessTokenFile } = await import('./credential-file.js');
const { openArchiveConnector } = await import('../agents/archive-connector.js');
const { withConnectorAccess } = await import('./connector-session.js');
const { matchesCurrentDraftReview } = await import('../storage/services/draft-reviews.js');
const { MockEmailConnector } = await import('../agents/email-connector.js');
let fileA: string; let fileB: string; let ownerFile: string; let ownerOutlookFile: string;
function credential(accounts: number[], capabilities: ('read' | 'write' | 'draft' | 'send' | 'ai')[] = ['read']) {
  const issued = issueAccessGrant({ label: 'archive fixture', accountIds: accounts, capabilities });
  const file = join(root, `${issued.grant.id}.token`); writeAccessTokenFile(file, issued.token); return { ...issued, file };
}
function providerCopy(subject: string, body: string) {
  effects.snapshot.mockResolvedValue({ revision: 'synthetic-revision', raw: Buffer.from([
    'From: a@example.invalid', 'To: recipient@example.invalid', 'Subject: ' + subject,
    'Content-Type: text/plain; charset=UTF-8', '', body,
  ].join('\r\n')) });
}
beforeAll(async () => {
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected network request'); }));
  await initDatabase(); runMigrations();
  getDatabase().exec(`INSERT INTO accounts(id,provider,backend,email) VALUES
    (1,'gmail','gmail-api','a@example.invalid'),(2,'gmail','gmail-api','b@example.invalid'),(4,'outlook','microsoft-graph','graph@example.invalid');
    INSERT INTO emails(id,account_id,provider_message_id,thread_id,from_address,to_addresses,subject,body_text,date,flags,labels) VALUES
    (11,1,'a-one','shared','a@example.invalid','[{"address":"recipient@example.invalid"}]','allowed one','allowed body','2026-01-01','','["INBOX"]'),
    (12,1,'a-two','shared','a@example.invalid','[]','allowed two','allowed body','2026-01-02','SEEN,FLAGGED','["INBOX"]'),
    (21,2,'b-one','shared','b@example.invalid','[]','forbidden subject','forbidden body','2026-01-03','','["INBOX"]'),
    (41,4,'graph-parent','graph-thread','sender@example.invalid','[]','parent subject','parent body','2026-01-04','','["INBOX"]');
    UPDATE emails SET raw_headers='{"message-id":"<parent@example.invalid>"}',reference_headers='<root@example.invalid>' WHERE id=11;
    INSERT INTO attachments(id,email_id,filename,mime_type,size_bytes) VALUES(111,11,'a.txt','text/plain',3),(121,21,'b.txt','text/plain',9);`);
  getDatabase().prepare('UPDATE emails SET raw_headers=?,reference_headers=? WHERE id=41')
    .run(JSON.stringify({ 'message-id': '<graph-parent@example.invalid>' }), '<root@example.invalid>');
  fileA = credential([1]).file; fileB = credential([2]).file; ownerFile = credential([1], ['read', 'write', 'draft']).file;
  ownerOutlookFile = credential([4], ['read', 'draft']).file;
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
      bcc: [{ email: 'blind@example.invalid' }], subject: 'Résumé — café', body: 'Résumé =41 東京',
      bodyHtml: '<p>Résumé =41 東京</p>', attachments: [{ id: 'part-1', filename: 'fixture.txt', mimeType: 'text/plain', size: 9,
        content: Buffer.from('synthetic').toString('base64') }] };
    expect(await writer.createDraft({ ...draft, from: 'A@example.invalid' })).toBe('draft-id');
    const raw = Buffer.from(effects.createDraft.mock.calls[0][0], 'base64url').toString('utf8');
    expect(raw).toContain('From: a@example.invalid'); expect(raw).toContain('To: recipient@example.invalid');
    expect(raw).toContain('Cc: copy@example.invalid'); expect(raw).toContain('Bcc: blind@example.invalid');
    expect(raw).toContain('Résumé — café'); expect(raw).toContain('filename="fixture.txt"');
    const parsed = await simpleParser(raw);
    expect(parsed.subject).toBe('Résumé — café');
    expect(parsed.text).toBe(draft.body);
    expect(parsed.html).toBe(draft.bodyHtml);
    effects.snapshot.mockResolvedValueOnce({ revision: 'r1', raw: Buffer.from(raw) });
    const providerReview = await writer.reviewDraft('multipart-case', draft);
    expect(providerReview.state).toBe('current');
    effects.snapshot.mockResolvedValueOnce({ revision: 'r1', raw: Buffer.from(raw) });
    await expect(writer.reviewDraft('multipart-case', { ...draft, bcc: [] })).rejects.toMatchObject({ code: 'DRAFT_REVIEW_CONFLICT' });
    expect(parsed.attachments[0]?.content.toString()).toBe('synthetic');
    await writer.updateDraft('draft-id', draft); await writer.deleteDraft('draft-id');
    expect(effects.updateDraft).toHaveBeenCalledWith('draft-id', expect.any(String), undefined, undefined);
    expect(effects.deleteDraft).toHaveBeenCalledWith('draft-id', undefined);
    expect(effects.send).not.toHaveBeenCalled();
    await writer.createDraft({ ...draft, replyToMessageId: '11' });
    const replyRaw = Buffer.from(effects.createDraft.mock.calls.at(-1)![0], 'base64url').toString('utf8');
    expect(effects.createDraft.mock.calls.at(-1)![1]).toBe('shared');
    expect(replyRaw).toContain('In-Reply-To: <parent@example.invalid>');
    expect(replyRaw).toContain('References: <root@example.invalid> <parent@example.invalid>');
    const beforeWrongAccountReply = effects.createDraft.mock.calls.length;
    await expect(writer.createDraft({ ...draft, replyToMessageId: '21' })).rejects.toThrow('Access denied');
    expect(effects.createDraft).toHaveBeenCalledTimes(beforeWrongAccountReply);
    const aliasDraft = { ...draft, from: 'verified@example.invalid' };
    await writer.createDraft(aliasDraft);
    const aliasRaw = Buffer.from(effects.createDraft.mock.calls.at(-1)![0], 'base64url');
    expect((await simpleParser(aliasRaw)).from?.value[0].address).toBe(aliasDraft.from);
    effects.snapshot.mockResolvedValueOnce({ revision: 'alias-r1', raw: aliasRaw });
    expect((await writer.reviewDraft('alias-draft', aliasDraft)).state).toBe('current');
    const beforeUnauthorizedAlias = effects.createDraft.mock.calls.length;
    await expect(writer.createDraft({ ...draft, from: 'alias@example.invalid' })).rejects.toThrow('not authorized for this account');
    expect(effects.createDraft).toHaveBeenCalledTimes(beforeUnauthorizedAlias);
    await expect(openArchiveConnector({ credentialFile: fileA, accountId: 2 })).rejects.toThrow('Access denied');
  });

  it('submits only the exact envelope of a current saved draft review',async()=>{
    const auth=credential([1],['read','draft','send']);
    const writer=await openArchiveConnector({credentialFile:auth.file});
    const draft={to:[{email:'recipient@example.invalid'}],subject:'Frozen subject',body:'Frozen body'};
    const {mailSendTool}=await import('../mcp/tools/mail-send.js');
    const {withAccessToken}=await import('./access.js');
    const invoke=async(input:object)=>JSON.parse((await withAccessToken(auth.token,()=>mailSendTool.handler(input))).content[0].text);
    providerCopy(draft.subject,draft.body);
    const review=await writer.reviewDraft('submit-fixture',draft);
    const fields={accountId:1,providerReviewId:review.id,to:[{address:draft.to[0].email}],subject:draft.subject,bodyText:draft.body};
    effects.revision.mockResolvedValue('synthetic-revision');
    const approval=await invoke(fields);
    expect(approval.state).toBe('review');
    expect((await invoke({...fields,to:[{address:'changed@example.invalid'}],approvalId:approval.approvalId})).success).toBe(false);
    effects.revision.mockResolvedValueOnce('new-revision');
    expect((await invoke({...fields,approvalId:approval.approvalId})).success).toBe(false);
    const next=await writer.reviewDraft('submit-fixture',draft);
    expect((await invoke({...fields,approvalId:approval.approvalId})).success).toBe(false);
    expect(effects.send).not.toHaveBeenCalled();
    const current={...fields,providerReviewId:next.id};
    const confirmed=await invoke(current);
    effects.send.mockResolvedValueOnce({id:'sent-fixture',labelIds:['SENT']});
    expect((await invoke({...current,approvalId:confirmed.approvalId})).state).toBe('sent_copy');
    expect((await invoke({...current,approvalId:confirmed.approvalId})).success).toBe(false);
    expect(effects.send).toHaveBeenCalledTimes(1);
    effects.send.mockClear();
  });
  it('binds a saved reply to its verified sender, thread, and exact reference headers',async()=>{
    const auth=credential([1],['read','draft','send']);
    const writer=await openArchiveConnector({credentialFile:auth.file});
    const draft={from:'verified@example.invalid',to:[{email:'recipient@example.invalid'}],
      subject:'Alias reply',body:'Fixture body',replyToMessageId:'11'};
    await writer.createDraft(draft);
    const raw=Buffer.from(effects.createDraft.mock.calls.at(-1)![0],'base64url');
    effects.snapshot.mockResolvedValueOnce({revision:'alias-reply-version',threadId:'shared',raw});
    const review=await writer.reviewDraft('alias-reply',draft);
    effects.revision.mockResolvedValue('alias-reply-version');
    const {mailSendTool}=await import('../mcp/tools/mail-send.js');
    const {withAccessToken}=await import('./access.js');
    const invoke=async(input:object)=>JSON.parse((await withAccessToken(auth.token,()=>mailSendTool.handler(input))).content[0].text);
    const fields={providerReviewId:review.id,from:draft.from,to:[{address:draft.to[0].email}],subject:draft.subject,
      bodyText:draft.body,threadId:'shared',inReplyTo:'<parent@example.invalid>',references:'<root@example.invalid> <parent@example.invalid>'};
    const {approvalId}=await invoke(fields);
    expect(approvalId).toBeTruthy();
    for (const change of [{from:'a@example.invalid'},{references:'<different@example.invalid>'},{threadId:'different'}]) {
      expect((await invoke({...fields,...change,approvalId})).success).toBe(false);
    }
    effects.send.mockResolvedValueOnce({id:'alias-sent',labelIds:['SENT']});
    expect((await invoke({...fields,approvalId})).success).toBe(true);
    const sent=await simpleParser(Buffer.from(effects.send.mock.calls.at(-1)![0],'base64url'));
    expect(sent.from?.value[0].address).toBe(draft.from);
    expect(sent.references).toEqual(['<root@example.invalid>','<parent@example.invalid>']);
    expect(effects.send.mock.calls.at(-1)![1]).toBe('shared');
    effects.send.mockClear();
  });
  it('stores content-free review versions and invalidates them before draft edits', async () => {
    const writer = await openArchiveConnector({ credentialFile: ownerFile });
    const draft = { to: [{ email: 'recipient@example.invalid' }], subject: 'Synthetic review subject', body: 'Synthetic review body' };
    await expect((await openArchiveConnector({ credentialFile: fileA })).reviewDraft('draft-id', draft)).rejects.toThrow('Access denied');
    providerCopy(draft.subject, 'different provider body');
    await expect(writer.reviewDraft('draft-id', draft)).rejects.toMatchObject({ code: 'DRAFT_REVIEW_CONFLICT' });
    providerCopy(draft.subject, draft.body);
    const first = await writer.reviewDraft('draft-id', draft);
    expect(first).toMatchObject({ accountId: 1, provider: 'gmail', providerDraftId: 'draft-id', version: 1, state: 'current' });
    expect(await withConnectorAccess(writer, ['read', 'draft'], () => matchesCurrentDraftReview(1, 'gmail', 'draft-id', first.version, draft))).toBe(true);
    const stored = getDatabase().prepare('SELECT * FROM draft_review_versions WHERE account_id=1').all();
    expect(JSON.stringify(stored)).not.toContain(draft.subject);
    expect(JSON.stringify(stored)).not.toContain(draft.body);
    expect(JSON.stringify(stored)).not.toContain('recipient@example.invalid');
    await expect(writer.updateDraft('draft-id', { ...draft, body: 'Edited synthetic review body' })).rejects.toMatchObject({ code: 'DRAFT_REVIEW_CONFLICT' });
    await writer.updateDraft('draft-id', { ...draft, body: 'Edited synthetic review body' }, first.version);
    expect(getDatabase().prepare('SELECT state FROM draft_review_versions WHERE id=?').get(first.id)).toEqual({ state: 'stale' });
    expect(await withConnectorAccess(writer, ['read', 'draft'], () => matchesCurrentDraftReview(1, 'gmail', 'draft-id', first.version, draft))).toBe(false);
    providerCopy(draft.subject, 'Edited synthetic review body');
    const second = await writer.reviewDraft('draft-id', { ...draft, body: 'Edited synthetic review body' });
    expect(second.version).toBe(2);
    await writer.deleteDraft('draft-id', second.version);
    expect(getDatabase().prepare('SELECT state FROM draft_review_versions WHERE id=?').get(second.id)).toEqual({ state: 'deleted' });
    expect(effects.deleteDraft).toHaveBeenCalledWith('draft-id', 'synthetic-revision');
    expect(effects.send).not.toHaveBeenCalled();
  });

  it('rejects a concurrent draft edit using an already consumed review version', async () => {
    const writer = await openArchiveConnector({ credentialFile: ownerFile });
    const draft = { to: [{ email: 'recipient@example.invalid' }], subject: 'Concurrent fixture', body: 'Synthetic version one' };
    providerCopy(draft.subject, draft.body);
    const review = await writer.reviewDraft('concurrent-draft', draft);
    effects.updateDraft.mockClear();
    const results = await Promise.allSettled([
      writer.updateDraft('concurrent-draft', { ...draft, body: 'Synthetic edit one' }, review.version),
      writer.updateDraft('concurrent-draft', { ...draft, body: 'Synthetic edit two' }, review.version),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    const rejected = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: 'DRAFT_REVIEW_CONFLICT' });
    expect(effects.updateDraft).toHaveBeenCalledTimes(1);
  });

  it.each(['update', 'delete', 'review'] as const)('rejects a delayed first review after a completed %s', async operation => {
    const writer = await openArchiveConnector({ credentialFile: ownerFile });
    const id = 'delayed-first-review-' + operation;
    const draft = { to: [{ email: 'recipient@example.invalid' }], subject: 'Delayed review', body: 'Original body' };
    providerCopy(draft.subject, draft.body);
    const original = await effects.snapshot();
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let resume!: () => void;
    const delay = new Promise<void>(resolve => { resume = resolve; });
    effects.snapshot.mockImplementationOnce(async () => { entered(); await delay; return original; });
    const pending = writer.reviewDraft(id, draft);
    await started;
    if (operation === 'update') await writer.updateDraft(id, { ...draft, body: 'Changed' });
    else if (operation === 'delete') await writer.deleteDraft(id);
    else await writer.reviewDraft(id, draft);
    resume();
    await expect(pending).rejects.toMatchObject({ code: 'DRAFT_REVIEW_CONFLICT' });
    const rows = getDatabase().prepare('SELECT version,state FROM draft_review_versions WHERE provider_draft_id=?').all(id);
    expect(rows).toEqual(operation === 'review' ? [{ version: 1, state: 'current' }] : []);
  });

  it.each(['updated', 'update-uncertain', 'delete-uncertain'] as const)(
    'invalidates a review recorded while the provider mutation is pending (%s)', async outcome => {
      const writer = await openArchiveConnector({ credentialFile: ownerFile });
      const id = 'in-flight-' + outcome;
      const draft = { to: [{ email: 'recipient@example.invalid' }], subject: 'Synthetic pending write', body: 'original' };
      providerCopy(draft.subject, draft.body);
      const first = await writer.reviewDraft(id, draft);
      let entered!: () => void;
      const pending = new Promise<void>(resolve => { entered = resolve; });
      let finish!: () => void;
      const response = new Promise<void>(resolve => { finish = resolve; });
      const effect = outcome === 'delete-uncertain' ? effects.deleteDraft : effects.updateDraft;
      effect.mockImplementationOnce(async () => {
        entered();
        await response;
        if (outcome !== 'updated') throw new Error('Synthetic provider timeout');
      });
      const mutation = outcome === 'delete-uncertain' ? writer.deleteDraft(id, first.version)
        : writer.updateDraft(id, { ...draft, body: 'replacement' }, first.version);
      await pending;
      const second = await writer.reviewDraft(id, draft);
      finish();
      if (outcome === 'updated') await mutation;
      else await expect(mutation).rejects.toThrow('Synthetic provider timeout');
      expect(await withConnectorAccess(writer, ['read', 'draft'], () =>
        matchesCurrentDraftReview(1, 'gmail', id, second.version, draft))).toBe(false);
    });

  it('creates Outlook reply drafts against the scoped provider message without sending', async () => {
    const outlook = await openArchiveConnector({ credentialFile: ownerOutlookFile });
    const id = await outlook.createDraft({ to: [{ email: 'sender@example.invalid' }], subject: 'Re: parent subject',
      body: 'Synthetic Graph reply', bodyHtml: '<p>Synthetic Graph reply</p>', replyToMessageId: '41',
      attachments: [{ id: 'part-1', filename: 'reply.txt', mimeType: 'text/plain', size: 9,
        content: Buffer.from('synthetic').toString('base64') }] });
    expect(id).toBe('outlook-reply-draft');
    expect(effects.outlookReply).toHaveBeenCalledTimes(1);
    const [providerId, mimeBase64] = effects.outlookReply.mock.calls[0] as [string, string];
    expect(providerId).toBe('graph-parent');
    const mime = Buffer.from(mimeBase64, 'base64').toString('utf8');
    expect(mime).toContain('In-Reply-To: <graph-parent@example.invalid>');
    const parsed = await simpleParser(mime);
    expect(parsed.text).toBe('Synthetic Graph reply');
    expect(parsed.attachments[0]?.filename).toBe('reply.txt');
    expect(parsed.attachments[0]?.content.toString()).toBe('synthetic');
    expect(effects.send).not.toHaveBeenCalled();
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
