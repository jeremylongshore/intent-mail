import { sendDigest } from '../storage/services/send-outbox.js';
/** The CLI/chat-facing account-bound adapter over the same archive as MCP and HTTP. */
import { type EmailConnector, type Email, type EmailDraft, type EmailThread, type EmailSearchOptions, type EmailSearchResult } from './email-connector.js';
import { EmailFlag, type Email as StoredEmail } from '../types/email.js';
import { AccessDeniedError, requireAccess, requireAccount, withAccessToken } from '../security/access.js';
import type { ClientAudience } from '../security/content-policy.js';
import { readAccessTokenFile } from '../security/credential-file.js';
import { bindConnectorSession, ConnectorSession } from '../security/connector-session.js';
import { initDatabase } from '../storage/database.js';
import { runMigrations } from '../storage/migrations.js';
import { getAccountById } from '../storage/services/account-storage.js';
import { getEmailById, getEmailsByThreadId, searchEmails, addLabels, removeLabels } from '../storage/services/email-storage.js';
import { getAttachmentsByEmailId } from '../storage/services/attachment-storage.js';
import { resourceAccount } from '../security/storage-scope.js';
import { flagAction, markReadAction, archiveAction } from '../connectors/email-actions.js';
import { getProviderClientForAccount } from '../connectors/provider-client.js';
import { composeMessage, mailSendTool, MailSendInputSchema } from '../mcp/tools/mail-send.js';
import { mailListLabelsTool } from '../mcp/tools/mail-list-labels.js';
import { matchesProviderDraft } from './draft-review.js';
import { DraftReviewConflictError, draftReviewCheckpoint, recordDraftReview, invalidateDraftReview, invalidateDraftReviewBeforeUpdate, markDraftReviewDeleted, type StoredDraftReview } from '../storage/services/draft-reviews.js';
import { z } from 'zod';

function localId(id: string): number {
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw new AccessDeniedError();
  resourceAccount('email', Number(id)); return Number(id);
}
function asEmail(email: StoredEmail): Email {
  const address = (a: { address: string; name?: string }) => ({ email: a.address, name: a.name });
  return {
    id: String(email.id), threadId: email.threadId ?? `message:${email.id}`,
    from: address(email.from), to: email.to.map(address), cc: email.cc?.map(address), bcc: email.bcc?.map(address),
    subject: email.subject, body: email.bodyText ?? '', bodyHtml: email.bodyHtml, snippet: email.snippet ?? '',
    date: new Date(email.date), labels: email.labels, isRead: email.flags.includes(EmailFlag.SEEN), isStarred: email.flags.includes(EmailFlag.FLAGGED),
    attachments: getAttachmentsByEmailId(email.id).map(a => ({ id: String(a.id), filename: a.filename, mimeType: a.mimeType, size: a.sizeBytes })),
  };
}
function unavailable(operation: string): never {
  throw Object.assign(new Error(`${operation} is not implemented by the archive adapter`), { code: 'CAPABILITY_UNAVAILABLE' });
}
const searchBounds = z.object({ limit: z.number().int().min(1).max(100).default(50), offset: z.number().int().min(0).default(0) });

export class ArchiveEmailConnector implements EmailConnector {
  constructor(readonly provider: string, private readonly session: ConnectorSession) { bindConnectorSession(this, session); }
  private connected = true;
  private read<T>(operation: () => T | Promise<T>): Promise<T> {
    return this.session.run(['read'], () => { if (!this.connected) throw new Error('Archive connector is disconnected'); return operation(); });
  }
  async isConnected(): Promise<boolean> { return this.session.run(['read'], () => this.connected); }
  async connect(): Promise<void> { await this.session.run(['read'], () => { this.connected = true; }); }
  async disconnect(): Promise<void> { this.connected = false; }
  async search(options: EmailSearchOptions): Promise<EmailSearchResult[]> {
    return this.read(() => {
      const { limit, offset } = searchBounds.parse(options);
      const flags: EmailFlag[] = []; const excludeFlags: EmailFlag[] = [];
      if (options.isRead !== undefined) (options.isRead ? flags : excludeFlags).push(EmailFlag.SEEN);
      if (options.isStarred !== undefined) (options.isStarred ? flags : excludeFlags).push(EmailFlag.FLAGGED);
      const labels = options.labels ?? [];
      return searchEmails({ accountId: this.session.accountId, query: options.query || undefined, from: options.from,
        to: options.to, subject: options.subject, hasAttachments: options.hasAttachment,
        flags, excludeFlags, labels, folder: options.folder, dateFrom: options.after?.toISOString(), dateTo: options.before?.toISOString(), limit, offset,
      }).items.map(e => ({ email: asEmail(e), score: 1, snippet: e.snippet ?? '', matchedFields: [] }));
    });
  }
  async getEmail(id: string): Promise<Email | null> { return this.read(() => { const e = getEmailById(localId(id)); return e ? asEmail(e) : null; }); }
  async getThread(id: string): Promise<EmailThread | null> {
    return this.read(() => {
      const messages = (id.startsWith('message:') ? [getEmailById(localId(id.slice(8)))!]
        : getEmailsByThreadId(id, this.session.accountId)).map(asEmail);
      if (!messages.length) return null;
      const participants = new Map(messages.flatMap(e => [e.from, ...e.to]).map(a => [a.email, a]));
      return { id, messages, subject: messages[0].subject, participants: [...participants.values()],
        lastMessageDate: messages[messages.length - 1].date, labels: [...new Set(messages.flatMap(e => e.labels))], isRead: messages.every(e => e.isRead) };
    });
  }
  async getEmails(folder: string, limit = 50, offset = 0): Promise<Email[]> { return (await this.search({ query: '', folder, limit, offset })).map(r => r.email); }
  async getFolders(): Promise<string[]> {
    return this.read(async () => {
      const result = JSON.parse((await mailListLabelsTool.handler({ accountId: this.session.accountId })).content[0].text) as { labels: { label: string }[] };
      return result.labels.map(l => l.label);
    });
  }
  private async mutate(ids: string[], operation: (id: number) => unknown | Promise<unknown>): Promise<void> {
    await this.session.run(['read', 'write'], async () => {
      if (!this.connected) throw new Error('Archive connector is disconnected');
      if (!Array.isArray(ids) || ids.length > 1000) throw new AccessDeniedError();
      const checked = ids.map(localId); // Preflight the entire batch before the first effect.
      for (const id of checked) { requireAccess('read', 'write'); requireAccount(this.session.accountId); await operation(id); }
    });
  }
  async applyLabel(ids: string[], label: string): Promise<void> { await this.mutate(ids, id => addLabels(id, [label])); }
  async removeLabel(ids: string[], label: string): Promise<void> { await this.mutate(ids, id => removeLabels(id, [label])); }
  async markAsRead(ids: string[]): Promise<void> { await this.mutate(ids, id => markReadAction(id, true)); }
  async markAsUnread(ids: string[]): Promise<void> { await this.mutate(ids, id => markReadAction(id, false)); }
  async star(ids: string[]): Promise<void> { await this.mutate(ids, id => flagAction(id, true)); }
  async unstar(ids: string[]): Promise<void> { await this.mutate(ids, id => flagAction(id, false)); }
  async archive(ids: string[]): Promise<void> { await this.mutate(ids, archiveAction); }
  async trash(ids: string[]): Promise<void> {
    await this.mutate(ids, async id => {
      const email = getEmailById(id)!; const client = await getProviderClientForAccount(email.accountId, 'delete');
      if (client.gmail) await client.gmail.trashMessage(email.providerMessageId);
      else await client.outlook!.moveMessage(email.providerMessageId, 'deleteditems');
      removeLabels(id, ['INBOX']); addLabels(id, ['TRASH']);
    });
  }
  async reviewSend(draft: EmailDraft, draftId: string): Promise<string> {
    return this.submission(draft,draftId);
  }
  async send(draft: EmailDraft, approvalId?: string, draftId?: string): Promise<string> {
    if (!approvalId) {
      return this.session.run(['read','send'], () => { throw new Error('Review the draft before sending'); });
    }
    return this.submission(draft,draftId,approvalId);
  }
  private async submission(draft: EmailDraft, draftId?: string, approvalId?: string): Promise<string> {
    return this.session.run(['read', 'send'], async () => {
      if (!this.connected) throw new Error('Archive connector is disconnected');
      const reply = draft.replyToMessageId ? getEmailById(localId(draft.replyToMessageId)) : undefined;
      const address = (a: { email: string; name?: string }) => ({ address: a.email, name: a.name });
      const result = JSON.parse((await mailSendTool.handler({ accountId: this.session.accountId, draftId, approvalId,
        to: draft.to.map(address), cc: draft.cc?.map(address), bcc: draft.bcc?.map(address), subject: draft.subject,
        bodyText: draft.body, bodyHtml: draft.bodyHtml, threadId: reply?.threadId ?? draft.threadId,
        from:draft.from, inReplyTo: reply?.rawHeaders?.['message-id'],
        references: [reply?.references,reply?.rawHeaders?.['message-id']].filter(Boolean).join(' ') || undefined,
        attachments: draft.attachments?.map(a => { if (!a.content) throw new Error('Attachment content is required'); return { filename: a.filename, mimeType: a.mimeType, content: a.content, contentId:a.id }; }),
      })).content[0].text) as { success: boolean; messageId?: string; approvalId?:string };
      if (result.success && !approvalId && result.approvalId) return result.approvalId;
      if (!result.success || !result.approvalId) throw new Error('Provider submission failed');
      return result.messageId ?? result.approvalId;
    });
  }
  async createLabel(_label: string): Promise<void> { await this.session.run(['read', 'write'], () => unavailable('Creating provider folders')); }
  async deleteLabel(_label: string): Promise<void> { await this.session.run(['read', 'write'], () => unavailable('Deleting provider folders')); }
  private async draftClient() {
    if (!this.connected) throw new Error('Archive connector is disconnected');
    requireAccess('read', 'draft'); requireAccount(this.session.accountId);
    const client = await getProviderClientForAccount(this.session.accountId, 'draft');
    requireAccess('read', 'draft'); requireAccount(this.session.accountId);
    return client;
  }
  private async validatedDraft(accountId: number, draft: EmailDraft, client: Awaited<ReturnType<ArchiveEmailConnector['draftClient']>>) {
    const account = getAccountById(accountId);
    if (!account) throw new AccessDeniedError();
    let from = account.email;
    if (draft.from !== undefined && draft.from.trim().toLowerCase() !== from.toLowerCase()) {
      if (!client.gmail) throw new Error('Draft From identity is not authorized for this account');
      from = await client.gmail.verifiedDraftAlias(z.email().parse(draft.from.trim()));
    }
    const reply = draft.replyToMessageId ? getEmailById(localId(draft.replyToMessageId)) : undefined;
    if (draft.replyToMessageId && !reply) throw new AccessDeniedError();
    const replyMessageId = reply?.rawHeaders?.['message-id'];
    const references = [reply?.references, replyMessageId].filter((value): value is string => Boolean(value)).join(' ');
    const normalized = MailSendInputSchema.parse({ accountId, to: draft.to.map(a => ({ address: a.email, name: a.name })),
      cc: draft.cc?.map(a => ({ address: a.email, name: a.name })), bcc: draft.bcc?.map(a => ({ address: a.email, name: a.name })),
      subject: draft.subject, bodyText: draft.body, bodyHtml: draft.bodyHtml, inReplyTo: replyMessageId,
      references: references || undefined, threadId: reply?.threadId ?? draft.threadId, attachments: draft.attachments?.map(a => {
        if (!a.content) throw new Error('Attachment content is required');
        return { filename: a.filename, mimeType: a.mimeType, content: a.content, contentId: a.id };
      }),
    });
    return { ...normalized, from, replyToProviderMessageId: reply?.providerMessageId };
  }
  private graphDraft(draft: Awaited<ReturnType<ArchiveEmailConnector['validatedDraft']>>) {
    return {
      subject: draft.subject,
      body: { contentType: draft.bodyHtml ? 'HTML' as const : 'Text' as const, content: draft.bodyHtml ?? draft.bodyText! },
      toRecipients: draft.to.map(a => ({ emailAddress: { address: a.address, name: a.name } })),
      ccRecipients: draft.cc?.map(a => ({ emailAddress: { address: a.address, name: a.name } })),
      bccRecipients: draft.bcc?.map(a => ({ emailAddress: { address: a.address, name: a.name } })),
      attachments: draft.attachments?.map(a => {
        return { '@odata.type': '#microsoft.graph.fileAttachment' as const, name: a.filename, contentType: a.mimeType, contentBytes: a.content, contentId: a.contentId };
      }),
    };
  }
  async createDraft(draft: EmailDraft): Promise<string> {
    return this.session.run(['read', 'draft'], async () => {
      const account = getAccountById(this.session.accountId);
      if (!account) throw new AccessDeniedError();
      const client = await this.draftClient();
      const normalized = await this.validatedDraft(account.id, draft, client);
      if (client.outlook) {
        if (normalized.replyToProviderMessageId) {
          const raw = composeMessage(normalized.from, normalized);
          const saved = await client.outlook.createReplyDraftMessage(normalized.replyToProviderMessageId,
            Buffer.from(raw).toString('base64'));
          if (!saved.id) throw new Error('Outlook did not return a reply draft ID');
          return saved.id;
        }
        const saved = await client.outlook.createDraftMessage(this.graphDraft(normalized));
        if (!saved.id) throw new Error('Outlook did not return a draft ID');
        return saved.id;
      }
      const raw = composeMessage(normalized.from, normalized);
      return client.gmail!.createDraftMessage(Buffer.from(raw).toString('base64url'), normalized.threadId);
    });
  }
  /** Persist a content-free immutable review version tied to this account and provider draft. */
  async reviewDraft(id: string, draft: EmailDraft): Promise<StoredDraftReview> {
    return this.session.run(['read', 'draft'], async () => {
      const account = getAccountById(this.session.accountId);
      if (!account) throw new AccessDeniedError();
      const reviewed = structuredClone(draft);
      const client = await this.draftClient();
      const normalized = await this.validatedDraft(account.id, reviewed, client);
      const checkpoint = draftReviewCheckpoint(account.id, account.provider, id);
      const snapshot = await (client.outlook ?? client.gmail!).getDraftSnapshot(id);
      if ((normalized.threadId && normalized.threadId !== snapshot.threadId) ||
          !(await matchesProviderDraft(snapshot.raw, reviewed, normalized.from, normalized.inReplyTo, normalized.references))) {
        throw new DraftReviewConflictError();
      }
      const content = MailSendInputSchema.parse(normalized);
      const digest = sendDigest(account.id,account.provider,normalized.from,content);
      return recordDraftReview(account.id, account.provider, id, reviewed, snapshot.revision, checkpoint,digest);
    });
  }
  async updateDraft(id: string, draft: EmailDraft, expectedReviewVersion?: number): Promise<void> {
    await this.session.run(['read', 'draft'], async () => {
      const account = getAccountById(this.session.accountId);
      if (!account) throw new AccessDeniedError();
      const client = await this.draftClient();
      const normalized = await this.validatedDraft(account.id, draft, client);
      const revision = invalidateDraftReviewBeforeUpdate(account.id, account.provider, id, expectedReviewVersion);
      try {
        if (client.outlook) await client.outlook.updateDraftMessage(id, this.graphDraft(normalized), revision);
        else {
          const raw = composeMessage(normalized.from, normalized);
          await client.gmail!.updateDraftMessage(id, Buffer.from(raw).toString('base64url'), revision, normalized.threadId);
        }
      } finally {
        // A review recorded during the remote write cannot attest to its outcome.
        invalidateDraftReview(account.id, account.provider, id);
      }
    });
  }
  async deleteDraft(id: string, expectedReviewVersion?: number): Promise<void> {
    await this.session.run(['read', 'draft'], async () => {
      const account = getAccountById(this.session.accountId);
      if (!account) throw new AccessDeniedError();
      const revision = invalidateDraftReviewBeforeUpdate(account.id, account.provider, id, expectedReviewVersion);
      const client = await this.draftClient();
      try {
        if (client.gmail) await client.gmail.deleteDraftMessage(id, revision);
        else await client.outlook!.deleteDraftMessage(id, revision);
      } catch (error) {
        // A transport failure can arrive after the provider applied the deletion.
        invalidateDraftReview(account.id, account.provider, id);
        throw error;
      }
      markDraftReviewDeleted(account.id, account.provider, id);
    });
  }
}

export interface ArchiveConnectorOptions { accountId?: number; credentialFile?: string; audience?: ClientAudience }
export async function openArchiveConnector(options: ArchiveConnectorOptions = {}): Promise<ArchiveEmailConnector> {
  const file = options.credentialFile ?? process.env.INTENTMAIL_ACCESS_TOKEN_FILE;
  const token = readAccessTokenFile(file); // Missing/unsafe credentials fail before opening storage.
  await initDatabase(); runMigrations();
  return withAccessToken(token, () => {
    requireAccess('read'); const id = requireAccount(options.accountId);
    const account = getAccountById(id)!;
    return new ArchiveEmailConnector(account.provider, new ConnectorSession(id, file!, options.audience));
  }, options.audience);
}
