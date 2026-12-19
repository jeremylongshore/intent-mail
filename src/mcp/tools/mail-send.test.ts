import Database from 'better-sqlite3';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SEND_OUTBOX_SCHEMA } from '../../storage/schema-v32.js';
/** Authorized send routing; transports and OAuth are synthetic, so no mail is delivered. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { simpleParser } from 'mailparser';
import { accessFixture } from '../../../tests/helpers/access.js';
import { issueAccessGrant, withAccessToken } from '../../security/access.js';
import { mailSendTool } from './mail-send.js';
const fake = vi.hoisted(() => ({
  provider: 'gmail',
  smtp:vi.fn(),
  sendGmail: vi.fn(), sendOutlook: vi.fn(),sendMime:vi.fn(), factory: vi.fn(),
}));
vi.mock('nodemailer',()=>({createTransport:()=>({sendMail:fake.smtp,close:vi.fn()})}));
vi.mock('../../storage/services/imap-profile.js',()=>({getImapProfile:()=>({connection:{
  preset:'gmail',readOnly:false,user:'sender@example.invalid',password:{kind:'env',name:'SYNTHETIC_OUTBOX_SECRET'}}})}));
let db: ReturnType<typeof accessFixture>;
vi.mock('../../storage/database.js', () => ({ getDatabase: () => db }));
vi.mock('../../storage/services/account-storage.js', () => ({
  getAccountById: async (id: number) => ({ id, isActive: true, provider: fake.provider, email: 'sender@example.invalid', tokens: { accessToken: 'synthetic', refreshToken: 'synthetic-refresh', expiresAt: '2099-01-01T00:00:00Z' } }),
}));
vi.mock('../../connectors/provider-client.js', () => ({ getProviderClientForAccount: fake.factory }));
let token: string;
beforeAll(() => { db = accessFixture(); db.exec(SEND_OUTBOX_SCHEMA); token = issueAccessGrant({ label: 'send fixture', accountIds: [1], capabilities: ['read', 'send'] }).token; });
afterAll(() => db.close());
beforeEach(() => {
  db.exec('DELETE FROM send_outbox');
  vi.clearAllMocks(); fake.provider = 'gmail';
  fake.factory.mockImplementation(async () => ({ gmail: { sendMessage: fake.sendGmail }, outlook: { sendMessage: fake.sendOutlook, sendMime:fake.sendMime } }));
  fake.sendGmail.mockResolvedValue({ id: 'synthetic-sent-id', threadId: 'synthetic-thread' });
  fake.sendOutlook.mockResolvedValue(undefined);
});
const base = { to: [{ address: 'recipient@example.invalid', name: 'Fixture' }], subject: 'Synthetic subject' };
async function send(input: Record<string, unknown>) {
  const review = await invoke(input);
  return invoke({...input,approvalId:review.approvalId});
}
async function invoke(input:Record<string,unknown>) {
  return JSON.parse((await withAccessToken(token, () => mailSendTool.handler({...base,...input}))).content[0].text);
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
  it('preserves both MIME alternatives and the parent headers on an Outlook reply',async()=>{
    fake.provider='outlook';
    const result=await send({inReplyTo:'<parent@example.invalid>',references:'<root@example.invalid> <parent@example.invalid>',
      bodyText:'Plain fixture',bodyHtml:'<p>HTML fixture</p>'});
    expect(result.state).toBe('accepted');
    const sent=await simpleParser(fake.sendMime.mock.calls[0][0]);
    expect(sent.messageId).toBe('<'+result.approvalId+'@intentmail.invalid>');
    expect(sent.inReplyTo).toBe('<parent@example.invalid>');
    expect(sent.references).toEqual(['<root@example.invalid>','<parent@example.invalid>']);
    expect(sent.text).toContain('Plain fixture');
    expect(sent.html).toContain('HTML fixture');
  });
  it('routes Outlook recipients, body and attachments through the selected account', async () => {
    fake.provider = 'outlook';
    const result = await send({ bodyHtml: '<p>Synthetic</p>', cc: [{ address: 'copy@example.invalid' }], bcc: [{ address: 'blind@example.invalid' }], attachments: [{ filename: 'fixture.txt', mimeType: 'text/plain', content: 'Zml4dHVyZQ==' }] });
    expect(result.success).toBe(true); expect(fake.sendGmail).not.toHaveBeenCalled();
    expect(fake.sendOutlook).toHaveBeenCalledWith(expect.objectContaining({ subject: 'Synthetic subject', body: { contentType: 'HTML', content: '<p>Synthetic</p>' }, attachments: [expect.objectContaining({ contentBytes: 'Zml4dHVyZQ==' })] }),result.approvalId);
    expect(fake.factory).toHaveBeenCalledExactlyOnceWith(1, 'send');
  });
  it('uses the authorized provider factory and reports failure without retrying submission', async () => {
    fake.sendGmail.mockRejectedValueOnce(new Error('synthetic submission failure'));
    const result = await send({ bodyText: 'Synthetic' });
    expect(result.success).toBe(false); expect(fake.factory).toHaveBeenCalledExactlyOnceWith(1, 'send'); expect(fake.sendGmail).toHaveBeenCalledOnce();
  });
  it('journals timeout after acceptance and reconciles against Sent without resubmission', async () => {
    const input = {bodyText:'timeout after accept'};
    const {approvalId} = await invoke(input);
    const sent = new Map<string,string>();
    fake.sendGmail.mockImplementationOnce(async (raw:string) => {
      const message = await simpleParser(Buffer.from(raw,'base64url'));
      sent.set(message.messageId!, 'synthetic-sent');
      throw new Error('synthetic timeout after accept');
    });
    const listMessages = vi.fn(async ({query,labelIds}) => {
      expect(labelIds).toEqual(['SENT']);
      return {messages:[{id:sent.get('<'+query.slice('rfc822msgid:'.length)+'>')}]};
    });
    fake.factory.mockResolvedValue({gmail:{sendMessage:fake.sendGmail,listMessages}});
    expect(await invoke({...input,approvalId})).toMatchObject({state:'unknown',success:false});
    const root = mkdtempSync(join(tmpdir(),'intentmail-submission-recovery-'));
    try {
      const path = join(root,'mail.db');
      await db.backup(path);
      db.close();
      db = new Database(path);
      expect((await invoke({...input,approvalId})).success).toBe(false);
      expect((await invoke(input)).success).toBe(false);
    const status = await withAccessToken(token,()=>mailSendTool.handler({receiptId:approvalId}));
    expect(JSON.parse(status.content[0].text)).toMatchObject({state:'sent_copy',sent_copy_id:'synthetic-sent'});
      expect(fake.sendGmail).toHaveBeenCalledOnce();
    } finally {
      const recovered = db.serialize();
      db.close();
      db = new Database(recovered);
      rmSync(root,{recursive:true,force:true});
    }
  });
  it('invalidates previous reviews when the same composition is edited and reverted', async () => {
    const input = {bodyText:'first',draftId:'acff9ec8-ab69-4f09-8b2d-44f3abc237b5'};
    const first = await invoke(input);
    const edited = await invoke({...input,bodyText:'second'});
    const reverted = await invoke(input);
    expect(new Set([first.approvalId,edited.approvalId,reverted.approvalId]).size).toBe(3);
    expect((await invoke({...input,approvalId:first.approvalId})).success).toBe(false);
    expect(fake.sendGmail).not.toHaveBeenCalled();
  });
  it('keeps a timed-out SMTP submission unknown and refuses a blind retry', async () => {
    fake.provider = 'imap';
    vi.stubEnv('SYNTHETIC_OUTBOX_SECRET','synthetic-fixture');
    try {
      const input = {bodyText:'SMTP timeout fixture'};
      const {approvalId} = await invoke(input);
      const accepted:string[] = [];
      fake.smtp.mockImplementationOnce(async message=>{
        accepted.push(message.messageId);
        throw new Error('synthetic SMTP connection lost after DATA acceptance');
      });
      expect(await invoke({...input,approvalId})).toMatchObject({state:'unknown',success:false});
      expect((await invoke({...input,approvalId})).success).toBe(false);
      expect(accepted).toEqual(['<'+approvalId+'@intentmail.invalid>']);
      expect(fake.smtp).toHaveBeenCalledOnce();
      db.exec(`ALTER TABLE emails ADD COLUMN provider_message_id TEXT;
        UPDATE emails SET provider_message_id='smtp-sent-17' WHERE id=1;
        CREATE TABLE message_group_dirty(account_id INTEGER,email_id INTEGER);
        CREATE TABLE message_group_evidence(account_id INTEGER,email_id INTEGER,message_id TEXT);
        CREATE TABLE message_sources(account_id INTEGER,email_id INTEGER,folder_id TEXT,present INTEGER);
        CREATE TABLE mail_folders(account_id INTEGER,folder_id TEXT,role TEXT);
        INSERT INTO mail_folders VALUES(1,'mail/sent','sent');
        INSERT INTO message_sources VALUES(1,1,'mail/sent',1);`);
      db.prepare('INSERT INTO message_group_evidence VALUES(1,1,?)').run(accepted[0]);
      const receipt = await withAccessToken(token,()=>mailSendTool.handler({receiptId:approvalId}));
      expect(JSON.parse(receipt.content[0].text)).toMatchObject({state:'sent_copy',sent_copy_id:'smtp-sent-17'});
      expect(fake.smtp).toHaveBeenCalledOnce();
    } finally {vi.unstubAllEnvs();}
  });
  it('rejects expired reviews and recipient changes before submission', async () => {
    const input = {bodyText:'reviewed body'};
    const {approvalId} = await invoke(input);
    expect((await invoke({...input,approvalId,to:[{address:'different@example.invalid'}]})).success).toBe(false);
    db.prepare('UPDATE send_outbox SET expires_at=0 WHERE id=?').run(approvalId);
    expect((await invoke({...input,approvalId})).success).toBe(false);
    expect(fake.sendGmail).not.toHaveBeenCalled();
  });
  it('denies read-only and foreign-account sends before touching OAuth or transports', async () => {
    const read = issueAccessGrant({ label: 'read fixture', accountIds: [1] });
    await expect(withAccessToken(read.token, () => mailSendTool.handler({ ...base, bodyText: 'Synthetic' }))).rejects.toThrow('Access denied');
    await expect(send({ accountId: 2, bodyText: 'Synthetic' })).rejects.toThrow('Access denied');
    expect(fake.factory).not.toHaveBeenCalled(); expect(fake.sendGmail).not.toHaveBeenCalled(); expect(fake.sendOutlook).not.toHaveBeenCalled();
  });
});
