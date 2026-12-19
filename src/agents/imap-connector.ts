/**
 * IMAP Email Connector
 *
 * Uses imapflow with explicit TLS and secret-reference configuration.
 */

import 'dotenv/config';
import type { ImapFlow } from 'imapflow';
import { connectImapSession } from '../connectors/imap-session.js';
import { createTransport, Transporter } from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { imapConfigFromEnv, resolveImapSecret, validateImapConfig, type ImapConfig } from '../connectors/imap-config.js';
import { assertDraftFromIdentity } from './email-connector.js';
import type {
  EmailConnector,
  Email,
  EmailThread,
  EmailDraft,
  EmailAddress,
  EmailSearchOptions,
  EmailSearchResult,
} from './email-connector.js';

/**
 * IMAP Email Connector using imapflow
 */
export class ImapEmailConnector implements EmailConnector {
  readonly provider = 'imap';
  private client: ImapFlow | null = null;
  private smtp: Transporter | null = null;
  private userEmail: string = '';
  private config: ImapConfig | null = null;
  private connecting = false;

  constructor(private readonly configured?: ImapConfig) {}

  async isConnected(): Promise<boolean> {
    return this.client !== null && this.client.usable;
  }

  async connect(): Promise<void> {
    if (this.connecting) throw new Error('IMAP connection is already in progress');
    if (this.client?.usable) return;
    this.connecting = true;
    let client: ImapFlow | null = null;
    try {
      const config = this.configured ? validateImapConfig(this.configured) : imapConfigFromEnv();
      this.config = config;
      this.userEmail = config.user;
      client = await connectImapSession(config);
      this.client = client;
      if (config.preset === 'gmail' && !config.readOnly) {
        const password = await resolveImapSecret(config.password);
        this.smtp = createTransport({ host: 'smtp.gmail.com', port: 587, secure: false,
          requireTLS: true, auth: { user: config.user, pass: password } });
      }
      console.error('[imap] Connected over TLS');
    } catch {
      client?.close();
      this.client = null;
      this.smtp?.close();
      this.smtp = null;
      // Never propagate library errors: they can contain credentials or server-controlled text.
      throw new Error('IMAP connection failed; check configuration, credentials and TLS trust');
    } finally {
      if (client?.options.auth && 'pass' in client.options.auth) client.options.auth.pass = undefined;
      this.connecting = false;
    }
  }

  async disconnect(): Promise<void> {
    const client = this.client;
    this.client = null;
    try { if (client?.usable) await client.logout(); }
    catch { throw new Error('IMAP logout failed; connection closed'); }
    finally { client?.close(); this.smtp?.close(); this.smtp = null; }
  }

  private requireWrite(): void {
    // Generic writes need provider folder mapping and separate qualification (o2v/n9a/56e).
    if (!this.config || this.config.readOnly || this.config.preset !== 'gmail') {
      const error = new Error('IMAP write capability is unavailable for this connection');
      Object.assign(error, { code: 'CAPABILITY_UNAVAILABLE' });
      throw error;
    }
  }

  // ---- Email Operations ----

  async search(options: EmailSearchOptions): Promise<EmailSearchResult[]> {
    if (!this.client) throw new Error('Not connected');

    const folder = options.folder === 'inbox' ? 'INBOX' : (options.folder || 'INBOX');
    const lock = await this.client.getMailboxLock(folder, { readOnly: true });

    try {
      // Build IMAP search criteria
      const criteria: any = {};
      if (options.query) criteria.text = options.query;
      if (options.from) criteria.from = options.from;
      if (options.to) criteria.to = options.to;
      if (options.subject) criteria.subject = options.subject;
      if (options.after) criteria.since = options.after;
      if (options.before) criteria.before = options.before;
      if (options.isRead === false) criteria.unseen = true;
      if (options.isRead === true) criteria.seen = true;

      // Search messages
      const searchResult = await this.client.search(criteria, { uid: true });
      const uids = Array.isArray(searchResult) ? searchResult : [];
      const limitedUids = uids.slice(-(options.limit || 20));

      const results: EmailSearchResult[] = [];

      for await (const msg of this.client.fetch(limitedUids, {
        envelope: true,
        flags: true,
        bodyStructure: true,
        source: { start: 0, maxLength: 500 }, // Get snippet
      }, { uid: true })) {
        const email = this.convertMessage(msg);
        results.push({
          email,
          score: 1,
          snippet: email.snippet,
          matchedFields: ['query'],
        });
      }

      return results.reverse(); // Most recent first
    } finally {
      lock.release();
    }
  }

  async getEmail(emailId: string): Promise<Email | null> {
    if (!this.client) throw new Error('Not connected');

    const lock = await this.client.getMailboxLock('INBOX', { readOnly: true });
    try {
      for await (const msg of this.client.fetch(emailId, {
        envelope: true,
        flags: true,
        bodyStructure: true,
        source: true,
      }, { uid: true })) {
        return this.convertMessage(msg);
      }
      return null;
    } finally {
      lock.release();
    }
  }

  async getThread(threadId: string): Promise<EmailThread | null> {
    // IMAP doesn't have native thread support
    const email = await this.getEmail(threadId);
    if (!email) return null;

    return {
      id: threadId,
      subject: email.subject,
      messages: [email],
      participants: [email.from, ...email.to],
      lastMessageDate: email.date,
      labels: email.labels,
      isRead: email.isRead,
    };
  }

  async getEmails(folder: string, limit = 50, _offset = 0): Promise<Email[]> {
    if (!this.client) throw new Error('Not connected');

    const mailboxFolder = folder.toLowerCase() === 'inbox' ? 'INBOX' : folder;
    const lock = await this.client.getMailboxLock(mailboxFolder, { readOnly: true });

    try {
      const status = await this.client.status(mailboxFolder, { messages: true });
      if (!status) throw new Error('Unable to read mailbox status');
      const total = status.messages || 0;
      const start = Math.max(1, total - limit + 1);

      const emails: Email[] = [];

      for await (const msg of this.client.fetch(`${start}:*`, {
        envelope: true,
        flags: true,
        bodyStructure: true,
      })) {
        emails.push(this.convertMessage(msg));
      }

      return emails.reverse(); // Most recent first
    } finally {
      lock.release();
    }
  }

  async getFolders(): Promise<string[]> {
    if (!this.client) throw new Error('Not connected');

    try {
      const mailboxes = await this.client.list();
      return mailboxes.map(m => m.path);
    } catch { throw new Error('IMAP folder listing failed'); }
  }

  // ---- Label Operations ----

  async applyLabel(emailIds: string[], label: string): Promise<void> {
    this.requireWrite();
    if (!this.client) throw new Error('Not connected');

    const lock = await this.client.getMailboxLock('INBOX');
    try {
      for (const uid of emailIds) {
        await this.client.messageCopy(uid, label, { uid: true });
      }
    } finally {
      lock.release();
    }
  }

  async removeLabel(emailIds: string[], _label: string): Promise<void> {
    this.requireWrite();
    // IMAP: cannot remove labels, only flags
    console.error(`[imap] removeLabel not fully supported, ${emailIds.length} messages`);
  }

  async createLabel(label: string): Promise<void> {
    this.requireWrite();
    if (!this.client) throw new Error('Not connected');
    await this.client.mailboxCreate(label);
  }

  async deleteLabel(label: string): Promise<void> {
    this.requireWrite();
    if (!this.client) throw new Error('Not connected');
    await this.client.mailboxDelete(label);
  }

  // ---- Draft & Send Operations ----

  async createDraft(draft: EmailDraft): Promise<string> {
    this.requireWrite();
    if (!this.client) throw new Error('Not connected');
    assertDraftFromIdentity(draft, this.userEmail);

    const raw = await this.buildRawEmail(draft);
    const result = await this.client.append('[Gmail]/Drafts', raw, ['\\Draft']);

    if (!result || !result.uid) throw new Error('Draft appended without a confirmed provider UID');
    return String(result.uid);
  }

  async updateDraft(draftId: string, draft: EmailDraft): Promise<string> {
    this.requireWrite();
    assertDraftFromIdentity(draft, this.userEmail);
    if (!/^[1-9]\d{0,9}$/.test(draftId) || Number(draftId) > 0xffffffff) throw new Error('Invalid draft UID');
    const successor = await this.createDraft(draft);
    if (successor === draftId) throw new Error('Unexpected replacement draft UID');
    try {
      await this.deleteDraft(draftId);
    } catch {
      throw Object.assign(new Error(`Replacement draft UID ${successor} was appended, but deletion of UID ${draftId} was not confirmed`), {
        code: 'DRAFT_REPLACEMENT_UNRECONCILED', originalUid: draftId, replacementUid: successor,
      });
    }
    return successor;
  }

  async deleteDraft(draftId: string): Promise<void> {
    this.requireWrite();
    if (!this.client) throw new Error('Not connected');

    if (!/^[1-9]\d{0,9}$/.test(draftId) || Number(draftId) > 0xffffffff) throw new Error('Invalid draft UID');
    const lock = await this.client.getMailboxLock('[Gmail]/Drafts');
    try {
      if (!await this.client.messageDelete(draftId, { uid: true })) {
        throw new Error('Draft deletion was not confirmed');
      }
    } finally {
      lock.release();
    }
  }

  async send(draft: EmailDraft): Promise<string> {
    this.requireWrite();
    if (!this.smtp) throw new Error('SMTP not connected');

    const info = await this.smtp.sendMail({
      from: this.userEmail,
      to: draft.to.map(a => a.name ? `"${a.name}" <${a.email}>` : a.email).join(', '),
      cc: draft.cc?.map(a => a.email).join(', '),
      bcc: draft.bcc?.map(a => a.email).join(', '),
      subject: draft.subject,
      text: draft.body,
      html: draft.bodyHtml,
    });

    console.error(`[imap] Email sent: ${info.messageId}`);
    return info.messageId || '';
  }

  // ---- Modification Operations ----

  async markAsRead(emailIds: string[]): Promise<void> {
    this.requireWrite();
    if (!this.client) throw new Error('Not connected');

    const lock = await this.client.getMailboxLock('INBOX');
    try {
      for (const uid of emailIds) {
        await this.client.messageFlagsAdd(uid, ['\\Seen'], { uid: true });
      }
    } finally {
      lock.release();
    }
  }

  async markAsUnread(emailIds: string[]): Promise<void> {
    this.requireWrite();
    if (!this.client) throw new Error('Not connected');

    const lock = await this.client.getMailboxLock('INBOX');
    try {
      for (const uid of emailIds) {
        await this.client.messageFlagsRemove(uid, ['\\Seen'], { uid: true });
      }
    } finally {
      lock.release();
    }
  }

  async star(emailIds: string[]): Promise<void> {
    this.requireWrite();
    if (!this.client) throw new Error('Not connected');

    const lock = await this.client.getMailboxLock('INBOX');
    try {
      for (const uid of emailIds) {
        await this.client.messageFlagsAdd(uid, ['\\Flagged'], { uid: true });
      }
    } finally {
      lock.release();
    }
  }

  async unstar(emailIds: string[]): Promise<void> {
    this.requireWrite();
    if (!this.client) throw new Error('Not connected');

    const lock = await this.client.getMailboxLock('INBOX');
    try {
      for (const uid of emailIds) {
        await this.client.messageFlagsRemove(uid, ['\\Flagged'], { uid: true });
      }
    } finally {
      lock.release();
    }
  }

  async trash(emailIds: string[]): Promise<void> {
    this.requireWrite();
    if (!this.client) throw new Error('Not connected');

    const lock = await this.client.getMailboxLock('INBOX');
    try {
      for (const uid of emailIds) {
        await this.client.messageMove(uid, '[Gmail]/Trash', { uid: true });
      }
    } finally {
      lock.release();
    }
  }

  async archive(emailIds: string[]): Promise<void> {
    this.requireWrite();
    if (!this.client) throw new Error('Not connected');

    const lock = await this.client.getMailboxLock('INBOX');
    try {
      for (const uid of emailIds) {
        await this.client.messageMove(uid, '[Gmail]/All Mail', { uid: true });
      }
    } finally {
      lock.release();
    }
  }

  // ---- Helper Methods ----

  private convertMessage(msg: any): Email {
    const envelope = msg.envelope || {};
    const flags = msg.flags || new Set();

    return {
      id: msg.uid?.toString() || msg.seq?.toString() || '',
      threadId: msg.uid?.toString() || '',
      from: this.parseAddress(envelope.from?.[0]),
      to: (envelope.to || []).map((a: any) => this.parseAddress(a)),
      cc: (envelope.cc || []).map((a: any) => this.parseAddress(a)),
      subject: envelope.subject || '(no subject)',
      body: msg.source?.toString()?.slice(0, 1000) || '',
      bodyHtml: undefined,
      date: envelope.date || new Date(),
      labels: Array.from(flags),
      isRead: flags.has('\\Seen'),
      isStarred: flags.has('\\Flagged'),
      attachments: [],
      snippet: envelope.subject?.slice(0, 100) || '',
    };
  }

  private parseAddress(addr: any): EmailAddress {
    if (!addr) return { email: '' };
    return {
      name: addr.name || undefined,
      email: addr.address || `${addr.mailbox || ''}@${addr.host || ''}`,
    };
  }

  private async buildRawEmail(draft: EmailDraft): Promise<Buffer> {
    const addresses = (items: EmailAddress[] = []) => items.map(item => ({ address: item.email, name: item.name ?? '' }));
    const message = new MailComposer({
      from: this.userEmail, to: addresses(draft.to), cc: addresses(draft.cc), bcc: addresses(draft.bcc),
      subject: draft.subject, text: draft.body, html: draft.bodyHtml, inReplyTo: draft.replyToMessageId,
      disableFileAccess: true, disableUrlAccess: true,
      attachments: draft.attachments?.map(item => {
        if (item.content === undefined) throw new Error('Attachment content is required');
        const content = Buffer.from(item.content, 'base64');
        if (content.length !== item.size) throw new Error('Attachment size mismatch');
        return { content, filename: item.filename, contentType: item.mimeType, cid: item.id };
      }),
    }).compile();
    message.keepBcc = true;
    return message.build();
  }
}

/**
 * Create IMAP connector instance
 */
export function createImapConnector(config?: ImapConfig): ImapEmailConnector {
  return new ImapEmailConnector(config);
}
