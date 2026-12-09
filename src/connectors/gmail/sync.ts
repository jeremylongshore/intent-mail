import { readSyncItem, resolveSyncItem, pendingSyncRetries, hasSyncFailures } from '../../sync/quarantine.js';
import { simpleParser, type AddressObject } from 'mailparser';
import { requireIngestionPolicy } from '../../security/content-policy.js';
import { getDatabase } from '../../storage/database.js';
import { getAccountById, updateSyncState } from '../../storage/services/account-storage.js';
import { getEmailByProviderMessageId, upsertEmail } from '../../storage/services/email-storage.js';
import { getAttachmentsByEmailId, upsertAttachmentsForEmail, type AttachmentInsertInput } from '../../storage/services/attachment-storage.js';
import { commitFolderPage, getFolderCursor, listFolders, upsertFolder, upsertMessageSource } from '../../storage/services/folder-state.js';
import { EmailFlag, type EmailAddress, type EmailUpsertInput } from '../../types/email.js';
import type { FolderCursor, VersionedCursor } from '../../types/sync-state.js';
import type { GmailClient } from './client.js';
import { GmailMessageFormat, type GmailMessage, type GmailSyncResult } from './types.js';
import { assertSyncLease, runAccountSync, type SyncTurnOptions } from '../../sync/account-lease.js';
import { rebuildMessageEvidence } from '../../storage/services/message-groups.js';
import { captureOriginal, captureArchivePart, commitSourceArchive, markArchiveParseFailure } from '../../storage/services/source-archive.js';
import { isSourcePurged } from '../../storage/purge-state.js';
import { MAX_ARCHIVE_BYTES } from '../../storage/blob-store.js';

export const GMAIL_MAILBOX_FOLDER = 'gmail:mailbox';
type GmailCursor = Extract<FolderCursor, { kind: 'gmail' }>;
type Part = NonNullable<GmailMessage['payload']>;
export interface GmailSyncOptions extends SyncTurnOptions {
  maxMessages?: number;
  maxPages?: number;
  forceInitial?: boolean;
  /** All mail, including Spam/Trash, is the default archive scope. */
  includeSpamTrash?: boolean;
}
export class GmailSyncError extends Error {
  readonly code = 'GMAIL_SYNC_INCOMPLETE';
  constructor(readonly reason: string) { super(`Gmail sync failed (${reason})`); }
}
function fail(code: string): never { throw new GmailSyncError(code); }
function status(error: unknown): number | undefined {
  const e = error as { response?: { status?: number }; status?: number; code?: number } | null;
  return e?.response?.status ?? e?.status ?? (typeof e?.code === 'number' ? e.code : undefined);
}
function validHistory(id: string): string {
  if (!/^\d+$/.test(id)) fail('INVALID_HISTORY_ID');
  return id;
}
function addresses(value?: AddressObject | AddressObject[]): EmailAddress[] {
  return (Array.isArray(value) ? value : value ? [value] : []).flatMap(a => a.value)
    .filter(a => !!a.address).map(a => ({ address: a.address!, name: a.name || undefined }));
}
function bodyPart(part: Part): boolean {
  return !part.filename && ['text/plain', 'text/html'].includes(part.mimeType) &&
    !part.headers?.some(h => h.name.toLowerCase() === 'content-disposition' && /^attachment(?:;|$)/i.test(h.value));
}

/** Decode in bounded chunks; Node's permissive base64 decoder must not hide damaged provider bytes. */
function* decodedBytes(encoded: string, expected?: number): Generator<Buffer> {
  if (typeof encoded !== 'string') fail('INCOMPLETE_MESSAGE');
  if (encoded.length > Math.ceil(MAX_ARCHIVE_BYTES / 3) * 4) fail('MESSAGE_TOO_LARGE');
  const unpadded = encoded.replace(/=+$/, '');
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(encoded) || unpadded.length % 4 === 1 ||
      (encoded.includes('=') && encoded.length % 4 !== 0)) fail('INVALID_MESSAGE_STRUCTURE');
  let size = 0;
  for (let offset = 0; offset < unpadded.length; offset += 65536) {
    const chunk = unpadded.slice(offset, offset + 65536); const bytes = Buffer.from(chunk, 'base64url');
    if (bytes.toString('base64url') !== chunk) fail('INVALID_MESSAGE_STRUCTURE');
    size += bytes.length; if (size > MAX_ARCHIVE_BYTES) fail('MESSAGE_TOO_LARGE');
    yield bytes;
  }
  if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 0 || size !== expected)) fail('TRUNCATED_MESSAGE_BODY');
}

/** Parse outside the commit transaction. Missing recipient headers are valid (e.g. BCC mail). */
async function parseMessage(message: GmailMessage, accountId: number) {
  if (!message.id || (message.labelIds !== undefined && !Array.isArray(message.labelIds)) || !message.payload) fail('INCOMPLETE_MESSAGE');
  const receivedAt = new Date(Number(message.internalDate));
  if (!/^\d+$/.test(message.internalDate) || !Number.isFinite(receivedAt.getTime())) fail('INVALID_MESSAGE_DATE');
  const headers = message.payload.headers ?? [];
  const mail = await simpleParser(headers.map(h => `${h.name}: ${h.value.replace(/\r?\n/g, ' ')}`).join('\r\n') + '\r\n\r\n',
    { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true, skipTextLinks: true });
  const attachments: Omit<AttachmentInsertInput, 'emailId'>[] = [];
  const text: string[] = []; const html: string[] = [];
  const visit = (part: Part) => {
    if (part.filename && part.body && (part.body.attachmentId || part.body.data !== undefined)) attachments.push({ filename: part.filename,
      mimeType: part.mimeType || 'application/octet-stream', sizeBytes: part.body.size ?? 0,
      contentId: part.headers?.find(h => h.name.toLowerCase() === 'content-id')?.value,
      providerAttachmentId: part.body.attachmentId ?? `gmail:part:${part.partId}` });
    if (bodyPart(part) && part.body?.data) {
      const contentType = part.headers?.find(h => h.name.toLowerCase() === 'content-type')?.value;
      const charset = contentType?.match(/charset\s*=\s*"?([^";\s]+)/i)?.[1] ?? 'utf-8';
      let decoded: string;
      try { decoded = new TextDecoder(charset).decode(Buffer.from(part.body.data, 'base64url')); }
      catch { fail('INVALID_MESSAGE_CHARSET'); }
      if (part.mimeType === 'text/plain') text.push(decoded);
      if (part.mimeType === 'text/html') html.push(decoded);
    }
    for (const child of part.parts ?? []) visit(child as Part);
  };
  visit(message.payload);
  const labels = [...new Set(message.labelIds ?? [])].sort();
  const flags: EmailFlag[] = [];
  if (!labels.includes('UNREAD')) flags.push(EmailFlag.SEEN);
  if (labels.includes('STARRED')) flags.push(EmailFlag.FLAGGED);
  if (labels.includes('DRAFT')) flags.push(EmailFlag.DRAFT);
  if (labels.includes('TRASH')) flags.push(EmailFlag.DELETED);
  const email: EmailUpsertInput = {
    accountId, providerMessageId: message.id, threadId: message.threadId,
    // Match the IMAP model: an absent From stays empty, never an invented identity.
    from: addresses(mail.from)[0] ?? { address: '' }, to: addresses(mail.to), cc: addresses(mail.cc), bcc: addresses(mail.bcc),
    subject: mail.subject ?? '', bodyText: text.length ? text.join('\n') : undefined,
    bodyHtml: html.length ? html.join('\n') : undefined, snippet: message.snippet,
    date: receivedAt.toISOString(), receivedAt: receivedAt.toISOString(), flags, labels,
    inReplyTo: mail.inReplyTo, references: Array.isArray(mail.references) ? mail.references.join(' ') : mail.references,
    rawHeaders: Object.fromEntries(headers.map(h => [h.name, h.value])), sizeBytes: message.sizeEstimate,
    hasAttachments: attachments.length > 0,
  };
  return { id: message.id, email, attachments };
}
type Parsed = Awaited<ReturnType<typeof parseMessage>>;
type Fetched = (Parsed & { archiveId: number }) | { id: string; absent: 'deleted' | 'excluded' } | { id: string; suppressed: true };

/** Durable Gmail backfill, reconciliation and history replay; all provider operations are reads. */
export class GmailSync {
  private client!: GmailClient;
  constructor(private source: GmailClient | (() => Promise<GmailClient>), private accountId: number) {}

  private active(): void {
    assertSyncLease(this.accountId);
    requireIngestionPolicy(this.accountId);
    if (!getAccountById(this.accountId)?.isActive) fail('ACCOUNT_INACTIVE');
  }
  private stored(): VersionedCursor | null {
    const stored = getFolderCursor(this.accountId, GMAIL_MAILBOX_FOLDER);
    if (stored && stored.cursor.kind !== 'gmail') fail('WRONG_CURSOR_KIND');
    return stored;
  }
  private commit(stored: VersionedCursor | null, cursor: GmailCursor, records: Fetched[] = []): GmailSyncResult {
    const result: GmailSyncResult = { messagesAdded: 0, messagesDeleted: 0, labelsChanged: 0, messagesProcessed: records.length,
      caughtUp: cursor.phase === 'ready', phase: cursor.phase!, syncType: 'delta', newHistoryId: '', syncedAt: new Date().toISOString() };
    commitFolderPage(this.accountId, GMAIL_MAILBOX_FOLDER, stored?.revision ?? 0, cursor, () => {
      this.active();
      const db = getDatabase();
      for (const record of records) {
        if ('suppressed' in record || isSourcePurged({ accountId: this.accountId, folderId: GMAIL_MAILBOX_FOLDER, epoch: '', remoteId: record.id })) continue;
        resolveSyncItem({ accountId: this.accountId, folderId: GMAIL_MAILBOX_FOLDER, epoch: '', remoteId: record.id }, 'absent' in record ? 'absent' : 'stored');
        const old = getEmailByProviderMessageId(this.accountId, record.id);
        if ('absent' in record) {
          if (old) {
            const present = db.prepare(`SELECT 1 FROM message_sources WHERE account_id=? AND folder_id=? AND remote_id=? AND present=1`)
              .get(this.accountId, GMAIL_MAILBOX_FOLDER, record.id);
            db.prepare('UPDATE message_sources SET present=0 WHERE account_id=? AND email_id=?').run(this.accountId, old.id);
            if (present && record.absent === 'deleted') result.messagesDeleted++;
          }
          continue;
        }
        const email = upsertEmail(record.email);
        commitSourceArchive(this.accountId, record.archiveId, email.id);
        if (!old) result.messagesAdded++;
        else if (JSON.stringify([...(old.labels ?? [])].sort()) !== JSON.stringify(record.email.labels)) result.labelsChanged++;
        // Gmail message content is normally immutable. Replay must preserve cached attachment IDs/paths.
        const oldAttachments = getAttachmentsByEmailId(email.id);
        const shape = (a: Omit<AttachmentInsertInput, 'emailId'>) => [a.providerAttachmentId, a.filename, a.mimeType, a.sizeBytes, a.contentId ?? null];
        if (JSON.stringify(oldAttachments.map(shape)) !== JSON.stringify(record.attachments.map(shape))) {
          upsertAttachmentsForEmail(email.id, record.attachments);
        }
        db.prepare('UPDATE message_sources SET present=0 WHERE account_id=? AND email_id=?').run(this.accountId, email.id);
        for (const folderId of [GMAIL_MAILBOX_FOLDER, ...record.email.labels!]) {
          if (folderId !== GMAIL_MAILBOX_FOLDER) {
            const known = db.prepare('SELECT 1 FROM mail_folders WHERE account_id=? AND folder_id=?').get(this.accountId, folderId);
            if (!known) upsertFolder({ accountId: this.accountId, folderId, displayName: folderId, role: 'label', selected: true });
          }
          upsertMessageSource({ accountId: this.accountId, folderId, epoch: '', remoteId: record.id, emailId: email.id, present: true });
        }
      }
      if (cursor.phase === 'ready' && !hasSyncFailures(this.accountId)) updateSyncState({ accountId: this.accountId,
        syncState: { lastHistoryId: cursor.historyId, lastSyncAt: result.syncedAt } });
      else if (!(stored?.cursor as GmailCursor | undefined)?.phase) {
        // Legacy checkpoints may come from the old truncated/failed backfill.
        updateSyncState({ accountId: this.accountId, syncState: {} });
      }
    });
    result.newHistoryId = getAccountById(this.accountId)?.syncState?.lastHistoryId ?? '';
    return result;
  }
  private async reset(stored: VersionedCursor | null, includeSpamTrash: boolean): Promise<void> {
    this.active();
    // This baseline is captured BEFORE any listing. Arrivals during backfill are replayed afterwards.
    const profile = await this.client.getUserProfile();
    this.active();
    const until = getDatabase().prepare('SELECT COALESCE(MAX(id),0) AS id FROM emails WHERE account_id=?')
      .get(this.accountId) as { id: number };
    this.commit(stored, { kind: 'gmail', archiveVersion: 1, historyId: validHistory(profile.historyId), phase: 'backfill',
      includeSpamTrash, reconcileAfter: 0, reconcileUntil: until.id });
  }
  private async inventory(includeSpamTrash: boolean): Promise<void> {
    this.active();
    const labels = await this.client.listLabels();
    this.active();
    getDatabase().transaction(() => {
      assertSyncLease(this.accountId);
      const ids = new Set(labels.map(label => label.id));
      for (const folder of listFolders(this.accountId)) if (folder.folderId !== GMAIL_MAILBOX_FOLDER && !ids.has(folder.folderId)) {
        upsertFolder({ ...folder, selected: false });
      }
      for (const label of labels) upsertFolder({ accountId: this.accountId, folderId: label.id, displayName: label.name,
        role: label.type === 'system' ? label.id.toLowerCase() : 'label',
        selected: includeSpamTrash || !['SPAM', 'TRASH'].includes(label.id) });
      assertSyncLease(this.accountId);
    })();
  }
  private async fetch(ids: string[], includeSpamTrash: boolean): Promise<Fetched[]> {
    const records: Fetched[] = [];
    for (const id of ids) {
      if (isSourcePurged({ accountId: this.accountId, folderId: GMAIL_MAILBOX_FOLDER, epoch: '', remoteId: id })) {
        records.push({ id, suppressed: true }); continue;
      }
      records.push(await readSyncItem({ accountId: this.accountId, folderId: GMAIL_MAILBOX_FOLDER, epoch: '', remoteId: id }, async (): Promise<Fetched> => {
        this.active();
        let message: GmailMessage;
        try { message = await this.client.getMessage(id, GmailMessageFormat.FULL); }
        catch (error) { if (status(error) === 404) return { id, absent: 'deleted' }; throw error; }
        this.active();
        if (!message || message.id !== id) fail('MESSAGE_ID_MISMATCH');
        if (message.labelIds !== undefined && !Array.isArray(message.labelIds)) fail('INCOMPLETE_MESSAGE');
        if (!includeSpamTrash && message.labelIds?.some(label => ['SPAM', 'TRASH'].includes(label))) return { id, absent: 'excluded' };
        let original: GmailMessage;
        try { original = await this.client.getMessage(id, GmailMessageFormat.RAW); }
        catch (error) { if (status(error) === 404) return { id, absent: 'deleted' }; throw error; }
        this.active();
        if (original.id !== id) fail('MESSAGE_ID_MISMATCH');
        if (typeof original.raw !== 'string' || !original.raw.length) fail('INCOMPLETE_MESSAGE');
        // sizeEstimate is explicitly an estimate, not an exact RFC 5322 byte count.
        const archiveId = await captureOriginal({ accountId: this.accountId, folderId: GMAIL_MAILBOX_FOLDER, epoch: '', remoteId: id }, decodedBytes(original.raw));
        const hydrate = async (part: Part): Promise<void> => {
          if (!part || (part.parts !== undefined && !Array.isArray(part.parts))) fail('INVALID_MESSAGE_STRUCTURE');
          if (part.body && (!Number.isSafeInteger(part.body.size) || part.body.size < 0)) fail('INVALID_ATTACHMENT_METADATA');
          if (part.body?.size > MAX_ARCHIVE_BYTES) fail('MESSAGE_TOO_LARGE');
          if (part.body?.attachmentId && part.body.data === undefined) {
            this.active();
            const body = await this.client.getAttachment(id, part.body.attachmentId);
            this.active();
            if (!body || typeof body.data !== 'string' || body.size !== part.body.size) fail('TRUNCATED_MESSAGE_BODY');
            part.body.data = body.data;
          }
          if (part.body?.data !== undefined) {
            // Even inline bytes without an attachment endpoint are durable archive parts.
            await captureArchivePart(this.accountId, archiveId, part.body.attachmentId ?? `gmail:part:${part.partId}`,
              decodedBytes(part.body.data, part.body.size));
          }
          for (const child of part.parts ?? []) await hydrate(child as Part);
        };
        try { if (message.payload) await hydrate(message.payload); }
        catch (error) { this.active(); markArchiveParseFailure(this.accountId, archiveId, 'ATTACHMENT_CAPTURE_FAILED'); throw error; }
        try { return { ...await parseMessage(message, this.accountId), archiveId }; }
        catch (error) {
          this.active(); markArchiveParseFailure(this.accountId, archiveId, error instanceof GmailSyncError ? 'INVALID_MESSAGE_METADATA' : 'MIME_PARSE_FAILED');
          if (error instanceof GmailSyncError) throw error; fail('INVALID_MESSAGE_STRUCTURE');
        }
      }, error => error instanceof GmailSyncError ? error.reason : undefined));
    }
    return records;
  }

  async run(options: GmailSyncOptions = {}): Promise<GmailSyncResult> {
    const { maxMessages = 1000, maxPages = 10 } = options;
    if (!Number.isSafeInteger(maxMessages) || maxMessages < 1 || maxMessages > 100000 ||
        !Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 100) fail('INVALID_LIMIT');
    return runAccountSync(this.accountId, async () => {
      this.active();
      const client = typeof this.source === 'function' ? await this.source() : this.source;
      this.active();
      this.client = client;
      const result = await this.runPages(options);
      await rebuildMessageEvidence(this.accountId);
      return result;
    }, options);
  }
  private async runPages({ maxMessages = 1000, maxPages = 10, forceInitial = false, includeSpamTrash }: GmailSyncOptions): Promise<GmailSyncResult> {
    if (!Number.isSafeInteger(maxMessages) || maxMessages < 1 || maxMessages > 100000 ||
        !Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 100) fail('INVALID_LIMIT');
    this.active();
    const folder = listFolders(this.accountId).find(f => f.folderId === GMAIL_MAILBOX_FOLDER);
    if (folder && !folder.selected) fail('FOLDER_UNSELECTED');
    if (!folder) upsertFolder({ accountId: this.accountId, folderId: GMAIL_MAILBOX_FOLDER, displayName: 'All Gmail mail', role: 'mailbox', selected: true });
    let stored = this.stored();
    const previous = stored?.cursor as GmailCursor | undefined;
    const selected = includeSpamTrash ?? previous?.includeSpamTrash ?? true;
    const syncType = !previous?.phase || !previous.archiveVersion || previous.phase === 'backfill' || previous.phase === 'reconcile' || forceInitial || previous.includeSpamTrash !== selected ? 'initial' : 'delta';
    if (!previous?.phase || !previous.archiveVersion || forceInitial || previous.includeSpamTrash !== selected) {
      await this.reset(stored, selected); stored = this.stored();
    }
    await this.inventory(selected);
    let total: GmailSyncResult = { messagesAdded: 0, messagesDeleted: 0, labelsChanged: 0, messagesProcessed: 0,
      caughtUp: false, phase: (stored!.cursor as GmailCursor).phase!, syncType, newHistoryId: getAccountById(this.accountId)?.syncState?.lastHistoryId ?? '', syncedAt: new Date().toISOString() };
    let resetOnce = false;
    for (let page = 0; page < maxPages && total.messagesProcessed < maxMessages; page++) {
      stored = this.stored();
      const cursor = stored!.cursor as GmailCursor;
      if (cursor.includeSpamTrash !== selected) fail('CURSOR_SCOPE_CHANGED');
      const limit = Math.min(100, maxMessages - total.messagesProcessed);
      let result: GmailSyncResult;
      const retries = pendingSyncRetries(this.accountId, GMAIL_MAILBOX_FOLDER, '', limit);
      if (retries.length) {
        result = this.commit(stored, cursor, await this.fetch(retries.map(item => item.remoteId), selected));
        // Repairing an item is separate from advancing its original page.
        result.caughtUp = false;
      } else if (cursor.phase === 'backfill') {
        this.active();
        let listed: Awaited<ReturnType<GmailClient['listMessages']>>;
        try { listed = await this.client.listMessages({ maxResults: limit, pageToken: cursor.pageToken, includeSpamTrash: selected }); }
        catch (error) {
          if (status(error) === 400 && cursor.pageToken && !resetOnce) { await this.reset(stored, selected); resetOnce = true; continue; }
          throw error;
        }
        if (listed.messages.length > limit || (listed.nextPageToken && listed.nextPageToken === cursor.pageToken)) fail('INVALID_MESSAGE_PAGE');
        const records = await this.fetch([...new Set(listed.messages.map(m => m.id))], selected);
        const next: GmailCursor = listed.nextPageToken ? { ...cursor, pageToken: listed.nextPageToken }
          : { ...cursor, phase: (cursor.reconcileUntil ?? 0) > 0 ? 'reconcile' : 'history', pageToken: undefined };
        result = this.commit(stored, next, records);
      } else if (cursor.phase === 'reconcile') {
        this.active();
        const known = getDatabase().prepare('SELECT id, provider_message_id FROM emails WHERE account_id=? AND id>? AND id<=? ORDER BY id LIMIT ?')
          .all(this.accountId, cursor.reconcileAfter ?? 0, cursor.reconcileUntil ?? 0, limit) as Array<{ id: number; provider_message_id: string }>;
        const records = await this.fetch(known.map(row => row.provider_message_id), selected);
        result = this.commit(stored, { ...cursor, reconcileAfter: known.at(-1)?.id ?? cursor.reconcileUntil,
          phase: known.length < limit || known.at(-1)?.id === cursor.reconcileUntil ? 'history' : 'reconcile' }, records);
      } else {
        let pending = cursor.pending;
        if (!pending) {
          this.active();
          let history: Awaited<ReturnType<GmailClient['listHistory']>>;
          try { history = await this.client.listHistory({ startHistoryId: cursor.historyId, pageToken: cursor.pageToken, maxResults: 100 }); }
          catch (error) {
            if ((status(error) === 404 || (status(error) === 400 && cursor.pageToken)) && !resetOnce) {
              await this.reset(stored, selected); resetOnce = true; continue;
            }
            throw error;
          }
          const endHistoryId = validHistory(history.historyId);
          if (BigInt(endHistoryId) < BigInt(cursor.historyId) || (history.nextPageToken && history.nextPageToken === cursor.pageToken)) fail('INVALID_HISTORY_PAGE');
          const ids = [...new Set(history.history.flatMap(record => [
            ...(record.messages ?? []).map(m => m.id), ...(record.messagesAdded ?? []).map(m => m.message.id),
            ...(record.messagesDeleted ?? []).map(m => m.message.id), ...(record.labelsAdded ?? []).map(m => m.message.id),
            ...(record.labelsRemoved ?? []).map(m => m.message.id),
          ]))];
          if (ids.length > 10000) fail('HISTORY_PAGE_TOO_LARGE');
          pending = { ids, nextPageToken: history.nextPageToken, endHistoryId };
          // Persist a large history page before slicing it, keeping the history anchor unchanged.
          const checkpoint: GmailCursor = { ...cursor, phase: 'history', pending };
          this.commit(stored, checkpoint);
          // Keep the revision we committed. A peer may advance after this commit;
          // rereading just its revision would pair our stale page with newer state.
          stored = { cursor: checkpoint, revision: stored!.revision + 1, updatedAt: '' };
        }
        const records = await this.fetch(pending.ids.slice(0, limit), selected);
        const remaining = pending.ids.slice(limit);
        const next: GmailCursor = remaining.length ? { ...cursor, phase: 'history', pending: { ...pending, ids: remaining } }
          : { kind: 'gmail', archiveVersion: 1, includeSpamTrash: selected, historyId: pending.nextPageToken ? cursor.historyId : pending.endHistoryId,
            phase: pending.nextPageToken ? 'history' : 'ready', pageToken: pending.nextPageToken };
        result = this.commit(stored, next, records);
      }
      total = { ...result, syncType, messagesAdded: total.messagesAdded + result.messagesAdded,
        messagesDeleted: total.messagesDeleted + result.messagesDeleted, labelsChanged: total.labelsChanged + result.labelsChanged,
        messagesProcessed: total.messagesProcessed + result.messagesProcessed };
      if (result.caughtUp) break;
    }
    // A reset at the budget boundary must report its durable phase, never a stale ready state.
    total.phase = (this.stored()!.cursor as GmailCursor).phase!;
    total.caughtUp = total.phase === 'ready' && !hasSyncFailures(this.accountId);
    return total;
  }

  /** Compatibility entrypoints resume the canonical cursor; caller-supplied history is never trusted. */
  async initialSync(maxMessages = 1000): Promise<GmailSyncResult> { return this.run({ maxMessages }); }
  async deltaSync(_startHistoryId?: string): Promise<GmailSyncResult> { return this.run(); }
  async sync(_lastHistoryId?: string): Promise<GmailSyncResult> { return this.run(); }
}
export function createGmailSync(client: GmailClient | (() => Promise<GmailClient>), accountId: number): GmailSync { return new GmailSync(client, accountId); }
