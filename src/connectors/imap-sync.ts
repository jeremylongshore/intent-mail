import { requireIngestionPolicy, DisclosureDeniedError } from '../security/content-policy.js';
import type { ImapFlow, FetchMessageObject, ListResponse } from 'imapflow';
import { simpleParser, type AddressObject } from 'mailparser';
import { createHash } from 'node:crypto';
import { connectImapSession } from './imap-session.js';
import { getImapProfile, type ImapProfile } from '../storage/services/imap-profile.js';
import { getAccountById, updateSyncState } from '../storage/services/account-storage.js';
import { getDatabase } from '../storage/database.js';
import { commitFolderPage, getFolderCursor, listFolders, upsertFolder, upsertMessageSource } from '../storage/services/folder-state.js';
import { upsertEmail } from '../storage/services/email-storage.js';
import { upsertAttachmentsForEmail } from '../storage/services/attachment-storage.js';
import { EmailFlag, type EmailAddress, type EmailUpsertInput } from '../types/email.js';
import type { FolderCursor } from '../types/sync-state.js';

type ImapCursor = Extract<FolderCursor, { kind: 'imap' }>;
export interface ImapSyncResult {
  accountId: number; messagesAdded: number; caughtUp: boolean; syncedAt: string;
  folders: Array<{ folderId: string; lastUid: number; uidValidity: string; caughtUp: boolean }>;
}
export class ImapSyncError extends Error {
  constructor(readonly code: string) { super(`IMAP sync failed (${code})`); }
}
function fail(code: string): never { throw new ImapSyncError(code); }
function active(accountId: number, signal?: AbortSignal): void {
  requireIngestionPolicy(accountId);
  if (signal?.aborted) fail('CANCELLED');
  if (!getAccountById(accountId)?.isActive) fail('ACCOUNT_INACTIVE');
}

function foldersToSync(list: ListResponse[], profile: ImapProfile): string[] {
  const selectable = list.filter(f => !f.flags.has('\\Noselect'));
  const inbox = selectable.find(f => f.path.toUpperCase() === 'INBOX');
  const sent = profile.options.sentFolder ? selectable.find(f => f.path === profile.options.sentFolder)
    : selectable.find(f => f.specialUse === '\\Sent') ?? selectable.find(f => f.path === 'Sent');
  if (!inbox || !sent || inbox.path === sent.path) fail('REQUIRED_FOLDER_MISSING');
  return [inbox.path, sent.path];
}

const flagMap: Record<string, EmailFlag> = {
  '\\Seen': EmailFlag.SEEN, '\\Flagged': EmailFlag.FLAGGED, '\\Answered': EmailFlag.ANSWERED,
  '\\Draft': EmailFlag.DRAFT, '\\Deleted': EmailFlag.DELETED,
};
function addresses(input?: AddressObject | AddressObject[]): EmailAddress[] {
  return (Array.isArray(input) ? input : input ? [input] : []).flatMap(a => a.value)
    .filter(a => !!a.address).map(a => ({ address: a.address!, name: a.name || undefined }));
}

async function parseMessage(message: FetchMessageObject, accountId: number, folderId: string, epoch: string, maxBytes: number) {
  if (!message.source || !message.uid || !message.internalDate) fail('INCOMPLETE_MESSAGE');
  if (message.source.length > maxBytes || (message.size ?? 0) > maxBytes) fail('MESSAGE_TOO_LARGE');
  if (message.size !== undefined && message.source.length !== message.size) fail('TRUNCATED_MESSAGE');
  const mail = await simpleParser(message.source, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true, skipTextLinks: true });
  const providerMessageId = 'imap:' + createHash('sha256').update(JSON.stringify([folderId, epoch, message.uid])).digest('hex');
  const receivedAt = new Date(message.internalDate).toISOString();
  const email: EmailUpsertInput = {
    accountId, providerMessageId, from: addresses(mail.from)[0] ?? { address: '' },
    to: addresses(mail.to), cc: addresses(mail.cc), bcc: addresses(mail.bcc),
    subject: mail.subject ?? '', bodyText: mail.text, bodyHtml: mail.html || undefined,
    snippet: mail.text?.slice(0, 200), date: mail.date?.toISOString() ?? receivedAt, receivedAt,
    flags: [...(message.flags ?? [])].flatMap(f => flagMap[f] ? [flagMap[f]] : []), labels: [folderId],
    inReplyTo: mail.inReplyTo, references: Array.isArray(mail.references) ? mail.references.join(' ') : mail.references,
    rawHeaders: Object.fromEntries(mail.headerLines.map(h => [h.key, h.line])),
    sizeBytes: message.source.length, hasAttachments: mail.attachments.length > 0,
  };
  const attachments = mail.attachments.map((a, index) => ({ filename: a.filename ?? `attachment-${index + 1}`,
    mimeType: a.contentType, sizeBytes: a.size, contentId: a.contentId,
    // Stable within this exact MIME message; retrieval/storage of bytes is owned by c0q.
    providerAttachmentId: `${providerMessageId}:attachment:${index + 1}`,
  }));
  return { uid: message.uid, email, attachments };
}

/** Fetch outside transactions; atomically commit parsed rows, source membership and cursor. */
export async function syncImapSession(
  client: ImapFlow, profile: ImapProfile,
  { maxMessages = 1000, signal }: { maxMessages?: number; signal?: AbortSignal } = {},
): Promise<ImapSyncResult> {
  if (!Number.isSafeInteger(maxMessages) || maxMessages < 1 || maxMessages > 100000) fail('INVALID_LIMIT');
  active(profile.accountId, signal);
  const selected = foldersToSync(await client.list(), profile);
  const configured = listFolders(profile.accountId);
  const result: ImapSyncResult = { accountId: profile.accountId, messagesAdded: 0, caughtUp: true, syncedAt: '', folders: [] };
  for (const [index, folderId] of selected.entries()) {
    active(profile.accountId, signal);
    const existing = configured.find(f => f.folderId === folderId);
    if (existing && !existing.selected) fail('FOLDER_UNSELECTED');
    upsertFolder({ accountId: profile.accountId, folderId, displayName: folderId, role: index ? 'sent' : 'inbox', selected: true });
    const lock = await client.getMailboxLock(folderId, { readOnly: true });
    try {
      const mailbox = client.mailbox;
      if (!mailbox || mailbox.uidValidity === undefined || mailbox.uidNext === undefined) fail('MISSING_UID_STATE');
      const epoch = mailbox.uidValidity.toString();
      const upper = Number(mailbox.uidNext) - 1;
      if (!/^[1-9]\d{0,9}$/.test(epoch) || Number(epoch) > 0xffffffff || !Number.isSafeInteger(upper) || upper < 0 || upper > 0xffffffff) fail('INVALID_UID_STATE');
      let stored = getFolderCursor(profile.accountId, folderId);
      if (stored && stored.cursor.kind !== 'imap') fail('WRONG_CURSOR_KIND');
      let reset = !stored || (stored.cursor as ImapCursor).uidValidity !== epoch;
      const since = new Date(Date.now() - profile.options.backfillDays * 86400_000);
      since.setUTCHours(0, 0, 0, 0);
      let cursor: ImapCursor = reset ? { kind: 'imap', uidValidity: epoch, lastUid: 0, backfill: { since: since.toISOString(), untilUid: upper } }
        : stored!.cursor as ImapCursor;
      if (!reset && cursor.lastUid > upper) fail('UID_STATE_REGRESSED');
      // Empty mailboxes still get a generation marker. Each loop consumes one bounded UID window/page.
      for (let page = 0; page < profile.options.maxPages && result.messagesAdded < maxMessages; page++) {
        active(profile.accountId, signal);
        const target = cursor.backfill?.untilUid ?? upper;
        const end = Math.min(target, cursor.lastUid + profile.options.uidWindow);
        const matches = end > cursor.lastUid ? await client.search({ uid: `${cursor.lastUid + 1}:${end}`,
          ...(cursor.backfill ? { since: new Date(cursor.backfill.since) } : {}) }, { uid: true }) : [];
        if (!Array.isArray(matches)) fail('SEARCH_FAILED');
        if (matches.some(uid => !Number.isInteger(uid) || uid <= cursor.lastUid || uid > end)) fail('INVALID_SEARCH_UID');
        const ids = [...new Set(matches)].sort((a, b) => a - b).slice(0, Math.min(profile.options.pageSize, maxMessages - result.messagesAdded));
        const parsed: Awaited<ReturnType<typeof parseMessage>>[] = [];
        let pageBytes = 0;
        // One bounded literal at a time. Parsing drops attachment buffers before the next fetch.
        for (const uid of ids) {
          active(profile.accountId, signal);
          const message = await client.fetchOne(String(uid), { uid: true, flags: true, internalDate: true, size: true,
            source: { start: 0, maxLength: profile.options.maxMessageBytes + 1 } }, { uid: true });
          // A message can be expunged between SEARCH and FETCH; retry without advancing over it.
          if (!message || message.uid !== uid) fail('MESSAGE_DISAPPEARED');
          if (parsed.length && pageBytes + (message.source?.length ?? 0) > profile.options.maxMessageBytes) break;
          parsed.push(await parseMessage(message, profile.accountId, folderId, epoch, profile.options.maxMessageBytes));
          pageBytes += message.source!.length;
        }
        const lastUid = parsed.length < matches.length ? parsed[parsed.length - 1].uid : end;
        const next: ImapCursor = { ...cursor, lastUid };
        if (next.backfill && lastUid >= next.backfill.untilUid) delete next.backfill;
        active(profile.accountId, signal);
        if (!client.mailbox || client.mailbox.uidValidity.toString() !== epoch) fail('UIDVALIDITY_CHANGED');
        commitFolderPage(profile.accountId, folderId, stored?.revision ?? 0, next, () => {
          if (reset) getDatabase().prepare('UPDATE message_sources SET present=0 WHERE account_id=? AND folder_id=? AND epoch<>?')
            .run(profile.accountId, folderId, epoch);
          for (const record of parsed) {
            const email = upsertEmail(record.email);
            upsertAttachmentsForEmail(email.id, record.attachments);
            upsertMessageSource({ accountId: profile.accountId, folderId, epoch, remoteId: String(record.uid), emailId: email.id, present: true });
          }
        });
        reset = false; cursor = next; stored = getFolderCursor(profile.accountId, folderId);
        result.messagesAdded += parsed.length;
        if (cursor.lastUid >= upper && !cursor.backfill) break;
      }
      const caughtUp = !reset && !cursor.backfill && cursor.lastUid >= upper;
      result.folders.push({ folderId, lastUid: cursor.lastUid, uidValidity: epoch, caughtUp });
      result.caughtUp &&= caughtUp;
    } finally { lock.release(); }
  }
  result.syncedAt = new Date().toISOString();
  if (result.caughtUp) updateSyncState({ accountId: profile.accountId, syncState: { lastSyncAt: result.syncedAt } });
  return result;
}

const inFlight = new Set<number>();
export async function syncImapAccount(accountId: number, options: { maxMessages?: number; signal?: AbortSignal } = {}): Promise<ImapSyncResult> {
  if (inFlight.has(accountId)) fail('SYNC_IN_PROGRESS');
  inFlight.add(accountId);
  let client: ImapFlow | undefined;
  const abort = () => client?.close();
  try {
    active(accountId, options.signal);
    const profile = getImapProfile(accountId);
    if (!profile) fail('PROFILE_MISSING');
    client = await connectImapSession(profile.connection);
    options.signal?.addEventListener('abort', abort, { once: true });
    return await syncImapSession(client, profile, options);
  } catch (error) {
    if (error instanceof ImapSyncError || error instanceof DisclosureDeniedError) throw error;
    return fail('PROVIDER_OR_STORAGE_FAILURE');
  } finally {
    options.signal?.removeEventListener('abort', abort);
    try { if (client?.usable) await client.logout(); } catch { /* Close regardless of logout acknowledgement. */ }
    client?.close(); inFlight.delete(accountId);
  }
}
