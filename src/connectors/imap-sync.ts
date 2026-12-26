import { readSyncItem, resolveSyncItem, resolveRetiredSyncItems, pendingSyncRetries, hasSyncFailures, SyncItemQuarantinedError, type SyncItem } from '../sync/quarantine.js';
import { requireIngestionPolicy, DisclosureDeniedError } from '../security/content-policy.js';
import { AccessDeniedError } from '../security/access.js';
import type { ImapFlow, FetchMessageObject, ListResponse } from 'imapflow';
import { simpleParser, type AddressObject } from 'mailparser';
import { createHash, randomUUID } from 'node:crypto';
import { connectImapSession, ImapConnectionError } from './imap-session.js';
import { getImapProfile, type ImapProfile } from '../storage/services/imap-profile.js';
import { getAccountById, updateSyncState } from '../storage/services/account-storage.js';
import { getDatabase } from '../storage/database.js';
import { commitFolderPage, getFolderCursor, listFolders, upsertFolder, upsertMessageSource } from '../storage/services/folder-state.js';
import { readImapJob, writeImapJob, commitImapJob, imapCoverage, type ImapJob, type VersionedImapJob, type ImapFolderCoverage } from '../storage/services/imap-state.js';
import { getEmailByProviderMessageId, upsertEmail, updateEmailFlags } from '../storage/services/email-storage.js';
import { upsertAttachmentsForEmail } from '../storage/services/attachment-storage.js';
import { EmailFlag, type EmailAddress, type EmailUpsertInput } from '../types/email.js';
import type { FolderCursor } from '../types/sync-state.js';
import { recordSyncTurnFailure, assertSyncLease, currentSyncSignal, runAccountSync, SyncAdmissionError, type SyncTurnOptions } from '../sync/account-lease.js';
import { rebuildMessageEvidence } from '../storage/services/message-groups.js';
import { SecretUnavailableError } from '../security/secret-source.js';
import { captureOriginal, captureArchivePart, commitSourceArchive, markArchiveParseFailure } from '../storage/services/source-archive.js';
import { isSourcePurged } from '../storage/purge-state.js';

type ImapCursor = Extract<FolderCursor, { kind: 'imap' }>;
export interface ImapSyncResult {
  accountId: number; messagesAdded: number; messagesDeleted: number; flagsChanged: number; messagesProcessed: number;
  supportsIdle: boolean; caughtUp: boolean; syncedAt: string; coverage: ImapFolderCoverage[];
  folders: Array<{ folderId: string; lastUid: number; uidValidity: string; caughtUp: boolean }>;
}
export class ImapSyncError extends Error {
  constructor(readonly code: string) { super(`IMAP sync failed (${code})`); }
}
function fail(code: string): never { throw new ImapSyncError(code); }
function active(accountId: number, signal = currentSyncSignal()): void {
  assertSyncLease(accountId);
  requireIngestionPolicy(accountId);
  if (signal?.aborted) fail('CANCELLED');
  if (!getAccountById(accountId)?.isActive) fail('ACCOUNT_INACTIVE');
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
  // Some servers (observed on Gmail) understate RFC822.SIZE. The IMAP literal carries its own exact length and the
  // byte limit is checked above, so only a short body proves truncation.
  if (message.size !== undefined && message.source.length < message.size) fail('TRUNCATED_MESSAGE');
  const archiveId = await captureOriginal({ accountId, folderId, epoch, remoteId: String(message.uid) }, [message.source],
    { expectedSize: message.size === undefined ? undefined : message.source.length, maxBytes });
  let mail: Awaited<ReturnType<typeof simpleParser>>;
  try { mail = await simpleParser(message.source, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true, skipTextLinks: true }); }
  catch {
    markArchiveParseFailure(accountId, archiveId, 'MIME_PARSE_FAILED');
    fail('INVALID_MESSAGE_STRUCTURE');
  }
  const providerMessageId = 'imap:' + createHash('sha256').update(JSON.stringify([folderId, epoch, message.uid])).digest('hex');
  const date = new Date(message.internalDate);
  if (!Number.isFinite(date.getTime())) {
    markArchiveParseFailure(accountId, archiveId, 'INVALID_MESSAGE_METADATA'); fail('INVALID_MESSAGE_DATE');
  }
  const receivedAt = date.toISOString();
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
    // Stable within this exact MIME message and its preserved source record.
    providerAttachmentId: `${providerMessageId}:attachment:${index + 1}`,
  }));
  try {
    for (let index = 0; index < mail.attachments.length; index++) {
      const part = mail.attachments[index];
      await captureArchivePart(accountId, archiveId, attachments[index].providerAttachmentId, [part.content], { expectedSize: part.size, maxBytes });
    }
  } catch (error) {
    active(accountId); markArchiveParseFailure(accountId, archiveId, 'ATTACHMENT_CAPTURE_FAILED'); throw error;
  }
  return { uid: message.uid, email, attachments, archiveId, providerFlags: [...(message.flags ?? [])].sort() };
}

/** LIST is a complete hierarchy response; commit its inventory only after successful completion. */
async function discover(client: ImapFlow, profile: ImapProfile, previous: VersionedImapJob | null, signal?: AbortSignal): Promise<void> {
  const listed = await client.list(); active(profile.accountId, signal);
  if (listed.length > 10000) fail('FOLDER_LIMIT');
  const old = new Map(listFolders(profile.accountId).map(f => [f.folderId, f]));
  const scope = profile.options.folderSelection;
  const cycle = randomUUID(); const seen = new Set<string>();
  const folders = listed.map((folder: ListResponse) => {
    const id = folder.path.toUpperCase() === 'INBOX' ? 'INBOX' : folder.path;
    if (!id || seen.has(id)) fail('INVALID_FOLDER_LIST'); seen.add(id);
    const selectable = !folder.flags.has('\\Noselect') && !folder.flags.has('\\NonExistent');
    const selected = selectable && (scope ? (!scope.include || scope.include.includes(id)) && !scope.exclude.includes(id) : old.get(id)?.selected ?? true);
    const role = folder.specialUse?.replace(/^\\/, '').toLowerCase() ?? (id === 'INBOX' ? 'inbox' : profile.options.sentFolder === id ? 'sent' : 'mail');
    return { accountId: profile.accountId, folderId: id, displayName: folder.name ?? id, selected, role,
      reason: !selectable ? 'NOT_SELECTABLE' : !selected ? 'NOT_SELECTED' : undefined };
  });
  const absent = [...new Set(scope?.include ?? [])].filter(id => !seen.has(id));
  const queue = folders.filter(f => f.selected).map(f => f.folderId).sort();
  const state: ImapJob = { cycle, folders: queue, index: 0, failed: absent.length,
    selection: JSON.stringify(scope ?? null), phase: queue.length ? 'sync' : 'ready' };
  const db = getDatabase();
  commitImapJob(profile.accountId, previous?.revision ?? 0, state, () => {
    for (const folder of folders) {
      upsertFolder(folder);
      db.prepare(`INSERT INTO imap_folder_inventory(account_id,folder_id,generation,status,reason) VALUES(?,?,?,?,?)
        ON CONFLICT(account_id,folder_id) DO UPDATE SET generation=excluded.generation,status=excluded.status,reason=excluded.reason`)
        .run(profile.accountId, folder.folderId, cycle, folder.selected ? 'pending' : 'excluded', folder.reason ?? null);
    }
    for (const id of absent) {
      upsertFolder({ accountId: profile.accountId, folderId: id, displayName: id, selected: true });
      db.prepare(`INSERT INTO imap_folder_inventory(account_id,folder_id,generation,status,reason) VALUES(?,?,?,'failed','FOLDER_NOT_LISTED')
        ON CONFLICT(account_id,folder_id) DO UPDATE SET generation=excluded.generation,status=excluded.status,reason=excluded.reason`)
        .run(profile.accountId, id, cycle);
    }
    db.prepare("UPDATE imap_folder_inventory SET status='missing',reason='NOT_LISTED' WHERE account_id=? AND generation<>?").run(profile.accountId, cycle);
    const retired = db.prepare(`SELECT folder_id FROM imap_folder_inventory WHERE account_id=?
      AND (status IN ('missing','excluded') OR reason='NOT_SELECTABLE')`).all(profile.accountId) as Array<{ folder_id: string }>;
    for (const folder of retired) resolveRetiredSyncItems(profile.accountId, folder.folder_id);
    db.prepare(`UPDATE message_sources SET present=0 WHERE account_id=? AND folder_id IN
      (SELECT folder_id FROM imap_folder_inventory WHERE account_id=? AND (status='missing' OR reason='NOT_SELECTABLE'))`).run(profile.accountId, profile.accountId);
    if (state.phase === 'ready' && state.failed === 0 && !hasSyncFailures(profile.accountId)) updateSyncState({ accountId: profile.accountId, syncState: { lastSyncAt: new Date().toISOString() } });
  });
}
function advance(state: ImapJob, done: boolean, failed = false): ImapJob {
  const next = { ...state, index: state.index + Number(done), failed: state.failed + Number(failed) };
  if (next.index === next.folders.length) next.phase = 'ready';
  return next;
}
function status(accountId: number, folderId: string, value: ImapFolderCoverage['status'], reason?: string): void {
  getDatabase().prepare(`UPDATE imap_folder_inventory SET status=?,reason=?,
    completed_at=CASE WHEN ?='complete' THEN datetime('now') ELSE completed_at END WHERE account_id=? AND folder_id=?`)
    .run(value, reason ?? null, value, accountId, folderId);
}
/** One bounded body or metadata page. No untrusted awaits occur inside SQLite writes. */
async function folderPage(client: ImapFlow, profile: ImapProfile, job: VersionedImapJob, remaining: number, signal?: AbortSignal) {
  const accountId = profile.accountId; const folderId = job.state.folders[job.state.index];
  const db = getDatabase(); const mailbox = client.mailbox;
  if (!mailbox || !mailbox.readOnly || mailbox.uidValidity === undefined || mailbox.uidNext === undefined) fail('MISSING_UID_STATE');
  const epoch = mailbox.uidValidity.toString(); const upper = Number(mailbox.uidNext) - 1;
  if (!/^[1-9]\d{0,9}$/.test(epoch) || Number(epoch) > 0xffffffff || !Number.isSafeInteger(upper) || upper < 0 || upper > 0xffffffff) fail('INVALID_UID_STATE');
  const stored = getFolderCursor(accountId, folderId);
  if (stored && stored.cursor.kind !== 'imap') fail('WRONG_CURSOR_KIND');
  const reset = !stored || (stored.cursor as ImapCursor).uidValidity !== epoch;
  const since = new Date(Date.now() - profile.options.backfillDays * 86400_000); since.setUTCHours(0, 0, 0, 0);
  const cursor: ImapCursor = reset ? { kind: 'imap', uidValidity: epoch, lastUid: 0, backfill: { since: since.toISOString(), untilUid: upper } }
    : structuredClone(stored!.cursor as ImapCursor);
  if (!reset && cursor.lastUid > upper) fail('UID_STATE_REGRESSED');
  if (!cursor.scan || cursor.scan.cycle !== job.state.cycle) {
    const known = db.prepare('SELECT COALESCE(MAX(email_id),0) id FROM message_sources WHERE account_id=? AND folder_id=? AND epoch=?')
      .get(accountId, folderId, epoch) as { id: number };
    cursor.scan = { cycle: job.state.cycle, untilUid: upper, phase: 'new', afterId: 0, untilId: known.id };
  }
  const limit = Math.min(profile.options.pageSize, remaining);
  const parsed: Awaited<ReturnType<typeof parseMessage>>[] = [];
  const metadata: Array<{ uid: number; emailId: number; present: boolean; flags?: string[] }> = [];
  const scan = cursor.scan;
  // Empty/newly caught-up mailboxes need no artificial body page before metadata reconciliation.
  if (!cursor.backfill && cursor.lastUid >= scan.untilUid) scan.phase = 'reconcile';
  let done = false;
  const resolved: Array<{ item: SyncItem; resolution: 'absent' | 'superseded' }> = [];
  let pageBytes = 0;
  const suppressed: number[] = [];
  const readBody = async (uid: number, retry = false) => {
    active(accountId, signal);
    if (isSourcePurged({ accountId, folderId, epoch, remoteId: String(uid) })) { suppressed.push(uid); return true; }
    return readSyncItem({ accountId, folderId, epoch, remoteId: String(uid) }, async () => {
    active(accountId, signal);
    const message = await client.fetchOne(String(uid), { uid: true, flags: true, internalDate: true, size: true,
      source: { start: 0, maxLength: profile.options.maxMessageBytes + 1 } }, { uid: true });
    active(accountId, signal);
    if (!message && retry) { resolved.push({ item: { accountId, folderId, epoch, remoteId: String(uid) }, resolution: 'absent' }); return true; }
    if (!message || message.uid !== uid) fail('MESSAGE_DISAPPEARED');
    if (parsed.length && pageBytes + (message.source?.length ?? 0) > profile.options.maxMessageBytes) return false;
    try { parsed.push(await parseMessage(message, accountId, folderId, epoch, profile.options.maxMessageBytes)); }
    catch (error) { if (error instanceof ImapSyncError) throw error; fail('INVALID_MESSAGE_STRUCTURE'); }
    pageBytes += message.source!.length;
    return true;
    }, error => error instanceof ImapSyncError ? error.code : undefined);
  };
  const retries = pendingSyncRetries(accountId, folderId, undefined, limit);
  if (retries.length) {
    for (const item of retries) {
      if (item.epoch !== epoch) resolved.push({ item, resolution: 'superseded' });
      else if (!await readBody(Number(item.remoteId), true)) break;
    }
    // Explicit repairs commit under the unchanged cursor. Normal paging resumes afterwards.
  } else if (scan.phase === 'new') {
    const target = cursor.backfill?.untilUid ?? scan.untilUid;
    const end = Math.min(target, cursor.lastUid + profile.options.uidWindow);
    const matches = end > cursor.lastUid ? await client.search({ uid: `${cursor.lastUid + 1}:${end}`,
      ...(cursor.backfill ? { since: new Date(cursor.backfill.since) } : {}) }, { uid: true }) : [];
    if (!Array.isArray(matches)) fail('SEARCH_FAILED');
    if (matches.some(uid => !Number.isInteger(uid) || uid <= cursor.lastUid || uid > end)) fail('INVALID_SEARCH_UID');
    const ids = [...new Set(matches)].sort((a, b) => a - b).slice(0, limit);
    for (const uid of ids) if (!await readBody(uid)) break;
    const processed = [...parsed.map(record => record.uid), ...suppressed];
    cursor.lastUid = processed.length < matches.length ? Math.max(cursor.lastUid, ...processed) : end;
    if (cursor.backfill && cursor.lastUid >= cursor.backfill.untilUid) delete cursor.backfill;
    if (!cursor.backfill && cursor.lastUid >= scan.untilUid) { scan.phase = 'reconcile'; done = scan.untilId === 0; }
  } else {
    const rows = db.prepare(`SELECT email_id,remote_id FROM message_sources
      WHERE account_id=? AND folder_id=? AND epoch=? AND email_id>? AND email_id<=? ORDER BY email_id LIMIT ?`)
      .all(accountId, folderId, epoch, scan.afterId, scan.untilId, limit) as Array<{ email_id: number; remote_id: string }>;
    const ids = rows.map(r => Number(r.remote_id));
    const fetched = ids.length ? await client.fetchAll(ids, { uid: true, flags: true }, { uid: true }) : [];
    const flags = new Map<number, string[]>();
    for (const item of fetched) {
      if (!ids.includes(item.uid) || flags.has(item.uid) || !(item.flags instanceof Set)) fail('INVALID_METADATA');
      flags.set(item.uid, [...item.flags].sort());
    }
    let processed = 0;
    for (const row of rows) {
      const uid = Number(row.remote_id);
      const archived = db.prepare(`SELECT 1 FROM archive_sources WHERE account_id=? AND folder_id=? AND epoch=? AND remote_id=?
        AND email_id=? AND parse_status='parsed' LIMIT 1`).get(accountId, folderId, epoch, row.remote_id, row.email_id);
      // Upgrade old metadata-only rows through the ordinary bounded, quarantined body path.
      if (flags.has(uid) && !archived) {
        if (!await readBody(uid)) break;
      } else metadata.push({ uid, emailId: row.email_id, present: flags.has(uid), flags: flags.get(uid) });
      scan.afterId = row.email_id; processed++;
    }
    if (!rows.length) scan.afterId = scan.untilId;
    done = processed === rows.length && (rows.length < limit || scan.afterId === scan.untilId);
  }
  active(accountId, signal);
  if (!client.mailbox || client.mailbox.uidValidity.toString() !== epoch) fail('UIDVALIDITY_CHANGED');
  const next = advance(job.state, done);
  const counts = { messagesAdded: 0, messagesDeleted: 0, flagsChanged: 0, messagesProcessed: parsed.length + metadata.length + resolved.length + suppressed.length };
  commitFolderPage(accountId, folderId, stored?.revision ?? 0, cursor, () => {
    active(accountId, signal); writeImapJob(accountId, job.revision, next);
    if (reset) db.prepare('UPDATE message_sources SET present=0 WHERE account_id=? AND folder_id=? AND epoch<>?').run(accountId, folderId, epoch);
    for (const { item, resolution } of resolved) resolveSyncItem(item, resolution);
    for (const record of parsed) {
      if (isSourcePurged({ accountId, folderId, epoch, remoteId: String(record.uid) })) continue;
      resolveSyncItem({ accountId, folderId, epoch, remoteId: String(record.uid) }, 'stored');
      const old = getEmailByProviderMessageId(accountId, record.email.providerMessageId);
      const email = upsertEmail(record.email);
      commitSourceArchive(accountId, record.archiveId, email.id);
      if (!old) { counts.messagesAdded++; upsertAttachmentsForEmail(email.id, record.attachments); }
      upsertMessageSource({ accountId, folderId, epoch, remoteId: String(record.uid), emailId: email.id, present: true, providerFlags: record.providerFlags });
    }
    for (const record of metadata) {
      if (isSourcePurged({ accountId, folderId, epoch, remoteId: String(record.uid) })) continue;
      const old = db.prepare('SELECT present,provider_flags FROM message_sources WHERE account_id=? AND folder_id=? AND epoch=? AND remote_id=?')
        .get(accountId, folderId, epoch, String(record.uid)) as { present: number; provider_flags: string | null };
      if (!record.present && old.present) counts.messagesDeleted++;
      if (record.flags) {
        if (old.provider_flags !== JSON.stringify(record.flags)) counts.flagsChanged++;
        updateEmailFlags(record.emailId, record.flags.flatMap(f => flagMap[f] ? [flagMap[f]] : []));
      }
      upsertMessageSource({ accountId, folderId, epoch, remoteId: String(record.uid), emailId: record.emailId,
        present: record.present, providerFlags: record.flags });
    }
    status(accountId, folderId, done ? 'complete' : 'partial');
    if (next.phase === 'ready' && next.failed === 0 && !hasSyncFailures(accountId)) updateSyncState({ accountId, syncState: { lastSyncAt: new Date().toISOString() } });
  });
  return counts;
}

/** Shared durable cycle for CLI, MCP and the collector; metadata reconciliation needs no CONDSTORE. */
export async function syncImapSession(client: ImapFlow, profile: ImapProfile,
  options: SyncTurnOptions & { maxMessages?: number } = {}): Promise<ImapSyncResult> {
  return runAccountSync(profile.accountId, async signal => {
    const abort = () => client.close();
    signal.addEventListener('abort', abort, { once: true });
    try {
      const result = await syncImapPages(client, profile, { ...options, signal });
      await rebuildMessageEvidence(profile.accountId); return result;
    }
    finally { signal.removeEventListener('abort', abort); }
  }, options);
}
async function syncImapPages(client: ImapFlow, profile: ImapProfile,
  { maxMessages = 1000, signal }: { maxMessages?: number; signal?: AbortSignal }): Promise<ImapSyncResult> {
  if (!Number.isSafeInteger(maxMessages) || maxMessages < 1 || maxMessages > 100000) fail('INVALID_LIMIT');
  active(profile.accountId, signal);
  let job = readImapJob(profile.accountId);
  if (!job || job.state.phase === 'ready' || job.state.selection !== JSON.stringify(profile.options.folderSelection ?? null)) {
    await discover(client, profile, job, signal);
  }
  const result: ImapSyncResult = { accountId: profile.accountId, messagesAdded: 0, messagesDeleted: 0, flagsChanged: 0,
    messagesProcessed: 0, supportsIdle: client.capabilities.has('IDLE'), caughtUp: false, syncedAt: '', folders: [], coverage: [] };
  for (let page = 0; page < profile.options.maxPages && result.messagesProcessed < maxMessages; page++) {
    job = readImapJob(profile.accountId)!;
    if (job.state.phase === 'ready') break;
    active(profile.accountId, signal);
    const folderId = job.state.folders[job.state.index]; if (!folderId) fail('FOLDER_QUEUE_INVALID');
    if (!listFolders(profile.accountId).find(f => f.folderId === folderId)?.selected) {
      const next = advance(job.state, true);
      commitImapJob(profile.accountId, job.revision, next, () => {
        status(profile.accountId, folderId, 'excluded', 'NOT_SELECTED');
        resolveRetiredSyncItems(profile.accountId, folderId);
        if (next.phase === 'ready' && next.failed === 0 && !hasSyncFailures(profile.accountId)) updateSyncState({ accountId: profile.accountId, syncState: { lastSyncAt: new Date().toISOString() } });
      }); continue;
    }
    let lock: Awaited<ReturnType<ImapFlow['getMailboxLock']>> | undefined;
    try {
      lock = await client.getMailboxLock(folderId, { readOnly: true });
      const counts = await folderPage(client, profile, job, maxMessages - result.messagesProcessed, signal);
      for (const key of ['messagesAdded', 'messagesDeleted', 'flagsChanged', 'messagesProcessed'] as const) result[key] += counts[key];
    } catch (error) {
      active(profile.accountId, signal);
      if (error instanceof AccessDeniedError || error instanceof DisclosureDeniedError || error instanceof SyncAdmissionError ||
          (error instanceof Error && 'code' in error && error.code === 'CURSOR_CONFLICT')) throw error;
      recordSyncTurnFailure(error);
      const code = error instanceof ImapSyncError || error instanceof SyncItemQuarantinedError ? error.code : 'PROVIDER_OR_STORAGE_FAILURE';
      commitImapJob(profile.accountId, job.revision, advance(job.state, true, true), () => status(profile.accountId, folderId, 'failed', code));
      if (!client.usable) break;
    } finally { lock?.release(); }
  }
  const final = readImapJob(profile.accountId)!;
  result.caughtUp = final.state.phase === 'ready' && final.state.failed === 0 && !hasSyncFailures(profile.accountId);
  result.coverage = imapCoverage(profile.accountId);
  result.folders = result.coverage.filter(f => f.selected).flatMap(f => {
    const cursor = getFolderCursor(profile.accountId, f.folderId)?.cursor;
    return cursor?.kind === 'imap' ? [{ folderId: f.folderId, lastUid: cursor.lastUid, uidValidity: cursor.uidValidity, caughtUp: f.status === 'complete' }] : [];
  });
  result.syncedAt = new Date().toISOString();
  return result;
}

export async function syncImapAccount(accountId: number, options: SyncTurnOptions & { maxMessages?: number } = {}): Promise<ImapSyncResult> {
  active(accountId, options.signal);
  return runAccountSync(accountId, async signal => {
    const result = await syncConnectedAccount(accountId, { ...options, signal });
    await rebuildMessageEvidence(accountId); return result;
  }, options);
}
async function syncConnectedAccount(accountId: number, options: { maxMessages?: number; signal: AbortSignal }): Promise<ImapSyncResult> {
  let client: ImapFlow | undefined;
  const abort = () => client?.close();
  try {
    active(accountId, options.signal);
    const profile = getImapProfile(accountId);
    if (!profile) fail('PROFILE_MISSING');
    client = await connectImapSession(profile.connection, options.signal);
    options.signal?.addEventListener('abort', abort, { once: true });
    options.signal.throwIfAborted();
    return await syncImapPages(client, profile, options);
  } catch (error) {
    if (error instanceof ImapSyncError || error instanceof DisclosureDeniedError || error instanceof AccessDeniedError ||
        error instanceof SyncAdmissionError || error instanceof SecretUnavailableError || error instanceof ImapConnectionError ||
        (error instanceof Error && 'code' in error && error.code === 'IMAP_CONFIGURATION_INVALID') || options.signal.aborted) throw error;
    return fail('PROVIDER_OR_STORAGE_FAILURE');
  } finally {
    try { if (client?.usable && !options.signal.aborted) await client.logout(); } catch { /* Close regardless of logout acknowledgement. */ }
    finally { options.signal.removeEventListener('abort', abort); client?.close(); }
  }
}
