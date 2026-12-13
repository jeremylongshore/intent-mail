import { readSyncItem, resolveSyncItem, resolveRetiredSyncItems, pendingSyncRetries, hasSyncFailures } from '../../sync/quarantine.js';
import { randomUUID } from 'node:crypto';
import { requireIngestionPolicy } from '../../security/content-policy.js';
import { getDatabase } from '../../storage/database.js';
import { getAccountById, updateSyncState } from '../../storage/services/account-storage.js';
import { getEmailByProviderMessageId, upsertEmail } from '../../storage/services/email-storage.js';
import { getAttachmentsByEmailId, upsertAttachmentsForEmail, type AttachmentInsertInput } from '../../storage/services/attachment-storage.js';
import { commitFolderPage, getFolderCursor, listFolders, upsertFolder, upsertMessageSource } from '../../storage/services/folder-state.js';
import { readGraphJob, commitGraphJob, writeGraphJob, type GraphJob, type VersionedGraphJob } from '../../storage/services/graph-state.js';
import { EmailFlag, type EmailUpsertInput } from '../../types/email.js';
import type { FolderCursor, VersionedCursor } from '../../types/sync-state.js';
import { OutlookClient, GraphRequestError, graphDeltaUrl, graphFolderUrl, validateGraphLink, type GraphMessage } from './client.js';
import { assertSyncLease, runAccountSync, type SyncTurnOptions } from '../../sync/account-lease.js';
import { rebuildMessageEvidence } from '../../storage/services/message-groups.js';
import { captureOriginal, captureArchivePart, commitSourceArchive, markArchiveParseFailure, markArchivePartUnavailable } from '../../storage/services/source-archive.js';
import { isSourcePurged } from '../../storage/purge-state.js';
import { BlobError, MAX_ARCHIVE_BYTES } from '../../storage/blob-store.js';

type GraphCursor = Extract<FolderCursor, { kind: 'graph' }>;
type Attachment = Omit<AttachmentInsertInput, 'emailId'>;
interface Fetched { id: string; email?: EmailUpsertInput; attachments?: Attachment[]; deleted?: boolean; archiveId?: number; suppressed?: boolean }
export class GraphSyncError extends Error {
  readonly code: string;
  constructor(readonly reason: string) { super(`Graph sync failed (${reason})`); this.code = reason === 'LEGACY_ID_CONFLICT' ? 'GRAPH_LEGACY_ID_CONFLICT' : 'GRAPH_SYNC_INCOMPLETE'; }
}
function fail(reason: string): never { throw new GraphSyncError(reason); }
function expired(error: unknown): boolean {
  return error instanceof GraphRequestError && (error.status === 410 || ['syncstatenotfound', 'errorinvalidsyncstatedata', 'invaliddeltatoken', 'resyncrequired'].includes(error.graphCode?.toLowerCase() ?? ''));
}
function missing(error: unknown): boolean { return error instanceof GraphRequestError && error.status === 404; }
export interface GraphSyncResult {
  messagesAdded: number; messagesDeleted: number; labelsChanged: number; messagesProcessed: number;
  caughtUp: boolean; phase: GraphJob['phase']; syncType: 'initial' | 'delta'; syncedAt: string;
  deltaLink: string; foldersCompleted: number; foldersTotal: number;
}
interface GraphSyncOptions extends SyncTurnOptions { maxMessages?: number; maxPages?: number; forceInitial?: boolean }
function parseMessage(message: GraphMessage, accountId: number): EmailUpsertInput {
  if (!message.id || !message.parentFolderId || !message.body || typeof message.body.content !== 'string') fail('INCOMPLETE_MESSAGE');
  const date = new Date(message.receivedDateTime || message.sentDateTime || message.createdDateTime || '');
  if (!Number.isFinite(date.getTime())) fail('INVALID_MESSAGE_DATE');
  const flags: EmailFlag[] = [];
  if (message.isRead) flags.push(EmailFlag.SEEN);
  if (message.isDraft) flags.push(EmailFlag.DRAFT);
  if (message.flag?.flagStatus === 'flagged') flags.push(EmailFlag.FLAGGED);
  const addresses = (values?: GraphMessage['toRecipients']) => (values ?? []).map(r => ({ address: r.emailAddress.address, name: r.emailAddress.name }));
  const type = message.body.contentType.toLowerCase();
  if (!['text', 'html'].includes(type)) fail('INVALID_BODY_TYPE');
  return { accountId, providerMessageId: message.id, threadId: message.conversationId,
    from: { address: message.from?.emailAddress?.address ?? '', name: message.from?.emailAddress?.name },
    to: addresses(message.toRecipients), cc: addresses(message.ccRecipients), bcc: addresses(message.bccRecipients),
    subject: message.subject ?? '', bodyText: type === 'text' ? message.body.content : undefined,
    bodyHtml: type === 'html' ? message.body.content : undefined, snippet: message.bodyPreview,
    date: date.toISOString(), receivedAt: message.receivedDateTime, flags, labels: [...(message.categories ?? [])].sort(),
    hasAttachments: message.hasAttachments,
    // internetMessageId is the message's own RFC identity, not an In-Reply-To value.
    rawHeaders: message.internetMessageId ? { 'Message-ID': message.internetMessageId } : undefined };
}

/** Folder discovery, identity conversion and page writes are resumable and revision-checked. */
export class OutlookSync {
  private client!: OutlookClient;
  constructor(private source: OutlookClient | (() => Promise<OutlookClient>), private accountId: number) {}
  private active(): void { assertSyncLease(this.accountId); requireIngestionPolicy(this.accountId); if (!getAccountById(this.accountId)?.isActive) fail('ACCOUNT_INACTIVE'); }
  private newCycle(state: GraphJob, reset = false): GraphJob {
    return { ...state, archiveVersion: 1, cycle: randomUUID(), phase: 'discover', queue: [{ parentId: null }], seen: [], folders: [], index: 0, reset };
  }
  private async migrate(job: VersionedGraphJob, limit: number): Promise<number> {
    this.active();
    const db = getDatabase();
    const rows = db.prepare('SELECT id,provider_message_id FROM emails WHERE account_id=? AND id>? AND id<=? ORDER BY id LIMIT ?')
      .all(this.accountId, job.state.migrationAfter, job.state.migrationUntil, limit) as Array<{ id: number; provider_message_id: string }>;
    const pending = rows.filter(row => !db.prepare(`SELECT 1 FROM graph_historical_copies WHERE account_id=? AND email_id=?
      UNION ALL SELECT 1 FROM graph_id_aliases WHERE account_id=? AND email_id=? AND resource_type='message' AND immutable_id=?`)
      .get(this.accountId, row.id, this.accountId, row.id, row.provider_message_id));
    const items = pending.flatMap(row => [
      { type: 'message' as const, source: row.provider_message_id, emailId: row.id, localId: row.id },
      ...getAttachmentsByEmailId(row.id).filter(a => a.providerAttachmentId).map(a => ({ type: 'attachment' as const, source: a.providerAttachmentId!, emailId: row.id, localId: a.id })),
    ]);
    const translated = new Map<string, string>();
    const ids = [...new Set(items.map(i => i.source))];
    for (let offset = 0; offset < ids.length; offset += 1000) {
      this.active();
      const requested = ids.slice(offset, offset + 1000);
      const response = await this.client.translateIds(requested);
      this.active();
      for (const item of response) {
        if (!requested.includes(item.sourceId) || !item.targetId || translated.has(item.sourceId)) fail('ID_TRANSLATION_INCOMPLETE');
        translated.set(item.sourceId, item.targetId);
      }
      if (requested.some(id => !translated.has(id))) fail('ID_TRANSLATION_INCOMPLETE');
    }
    const done = rows.length < limit || rows.at(-1)?.id === job.state.migrationUntil;
    const state = { ...job.state, migrationAfter: rows.at(-1)?.id ?? job.state.migrationUntil, phase: done ? 'discover' as const : 'migrate' as const };
    commitGraphJob(this.accountId, job.revision, state, () => {
      for (const item of items) {
        const target = translated.get(item.source)!;
        if (item.type === 'message') {
          const conflict = db.prepare('SELECT id FROM emails WHERE account_id=? AND provider_message_id=? AND id<>?').get(this.accountId, target, item.localId);
          if (conflict) fail('LEGACY_ID_CONFLICT');
          db.prepare('UPDATE emails SET provider_message_id=? WHERE id=? AND account_id=?').run(target, item.localId, this.accountId);
          db.prepare('UPDATE message_sources SET remote_id=?,epoch=? WHERE account_id=? AND email_id=?').run(target, 'immutable', this.accountId, item.emailId);
        } else db.prepare('UPDATE attachments SET provider_attachment_id=? WHERE id=? AND email_id=?').run(target, item.localId, item.emailId);
        db.prepare(`INSERT INTO graph_id_aliases(account_id,resource_type,source_id,immutable_id,email_id) VALUES(?,?,?,?,?)
          ON CONFLICT(account_id,resource_type,source_id) DO UPDATE SET immutable_id=excluded.immutable_id,email_id=excluded.email_id`)
          .run(this.accountId, item.type, item.source, target, item.emailId);
      }
    });
    return rows.length;
  }
  private async discover(job: VersionedGraphJob): Promise<void> {
    const item = job.state.queue[0]; if (!item) fail('DISCOVERY_QUEUE_EMPTY');
    this.active();
    let response: Awaited<ReturnType<OutlookClient['listFolderPage']>>;
    try { response = await this.client.listFolderPage(item.parentId, item.link); }
    catch (error) {
      if (expired(error)) { commitGraphJob(this.accountId, job.revision, this.newCycle(job.state, job.state.reset), () => undefined); return; }
      if (missing(error) && item.parentId !== null) response = { value: [] }; else throw error;
    }
    this.active();
    const nextLink = response['@odata.nextLink'];
    if (nextLink) { validateGraphLink(nextLink, new URL(graphFolderUrl(item.parentId)).pathname); if (nextLink === item.link) fail('REPEATED_FOLDER_PAGE'); }
    if (!Array.isArray(response.value)) fail('INVALID_FOLDER_PAGE');
    const seen = new Set(job.state.seen); const queue = job.state.queue.slice(1);
    if (nextLink) queue.unshift({ ...item, link: nextLink });
    for (const folder of response.value) {
      if (!folder.id || typeof folder.displayName !== 'string' || !Number.isSafeInteger(folder.childFolderCount) || folder.childFolderCount! < 0) fail('INVALID_FOLDER');
      if (!seen.has(folder.id)) {
        seen.add(folder.id);
        if (folder.childFolderCount! > 0) queue.push({ parentId: folder.id });
      }
    }
    let state: GraphJob = { ...job.state, queue, seen: [...seen] };
    const db = getDatabase();
    commitGraphJob(this.accountId, job.revision, state, () => {
      const previous = new Map(listFolders(this.accountId).map(f => [f.folderId, f]));
      for (const folder of response.value) {
        const virtual = folder['@odata.type'] === '#microsoft.graph.mailSearchFolder';
        upsertFolder({ accountId: this.accountId, folderId: folder.id, displayName: folder.displayName,
          role: virtual ? 'search' : folder.isHidden ? 'hidden' : 'mail', selected: virtual ? false : previous.get(folder.id)?.selected ?? true });
        db.prepare(`INSERT INTO graph_folder_inventory(account_id,folder_id,generation,present) VALUES(?,?,?,1)
          ON CONFLICT(account_id,folder_id) DO UPDATE SET generation=excluded.generation,present=1`)
          .run(this.accountId, folder.id, job.state.cycle);
      }
      if (!queue.length) {
        db.prepare('UPDATE graph_folder_inventory SET present=0 WHERE account_id=? AND generation<>?').run(this.accountId, job.state.cycle);
        const retired = db.prepare(`SELECT f.folder_id FROM mail_folders f JOIN graph_folder_inventory i USING(account_id,folder_id)
          WHERE f.account_id=? AND (f.selected=0 OR i.present=0)`).all(this.accountId) as Array<{ folder_id: string }>;
        for (const folder of retired) resolveRetiredSyncItems(this.accountId, folder.folder_id);
        db.prepare(`UPDATE message_sources SET present=0 WHERE account_id=? AND folder_id IN
          (SELECT folder_id FROM graph_folder_inventory WHERE account_id=? AND present=0)`).run(this.accountId, this.accountId);
        const folders = db.prepare(`SELECT f.folder_id FROM mail_folders f JOIN graph_folder_inventory i USING(account_id,folder_id)
          WHERE f.account_id=? AND f.selected=1 AND i.present=1 ORDER BY f.folder_id`).all(this.accountId) as Array<{ folder_id: string }>;
        state = { ...state, folders: folders.map(f => f.folder_id), index: 0, phase: folders.length ? 'sync' : 'ready' };
        // Same transaction/revision: finish discovery after its inventory writes.
        db.prepare('UPDATE graph_sync_jobs SET state_json=? WHERE account_id=?').run(JSON.stringify(state), this.accountId);
        if (state.phase === 'ready' && !hasSyncFailures(this.accountId)) updateSyncState({ accountId: this.accountId, syncState: { lastSyncAt: new Date().toISOString() } });
      }
    });
  }
  private async fetch(ids: string[], folderId: string): Promise<Fetched[]> {
    const records: Fetched[] = [];
    for (const id of ids) {
      if (isSourcePurged({ accountId: this.accountId, folderId, epoch: 'immutable', remoteId: id })) {
        records.push({ id, suppressed: true }); continue;
      }
      records.push(await readSyncItem({ accountId: this.accountId, folderId, epoch: 'immutable', remoteId: id }, async (): Promise<Fetched> => {
        this.active(); let message: GraphMessage;
        try { message = await this.client.getMessage(id); }
        catch (error) { if (missing(error)) return { id, deleted: true }; throw error; }
        this.active();
        if (!message || message.id !== id || !message.parentFolderId) fail('MESSAGE_IDENTITY_MISMATCH');
        if (message.parentFolderId !== folderId) return { id };
        let archiveId: number;
        try {
          archiveId = await this.client.consumeMessageSource(id, (bytes, expectedSize) => captureOriginal(
            { accountId: this.accountId, folderId, epoch: 'immutable', remoteId: id }, bytes, { expectedSize }));
        } catch (error) { if (missing(error)) return { id, deleted: true }; throw error; }
        let email: EmailUpsertInput;
        try { email = parseMessage(message, this.accountId); }
        catch (error) {
          this.active(); markArchiveParseFailure(this.accountId, archiveId, 'INVALID_MESSAGE_METADATA');
          if (error instanceof GraphSyncError) throw error; fail('INVALID_MESSAGE_STRUCTURE');
        }
        this.active();
        let attachments: Awaited<ReturnType<OutlookClient['listAttachments']>>;
        try {
          attachments = await this.client.listAttachments(id);
          if (attachments.some(a => !a || typeof a.id !== 'string' || !a.id || !Number.isSafeInteger(a.size) || a.size < 0)) fail('INVALID_ATTACHMENT_METADATA');
          for (const attachment of attachments) {
            this.active();
            if (attachment['@odata.type'] === '#microsoft.graph.referenceAttachment') {
              markArchivePartUnavailable(this.accountId, archiveId, attachment.id, 'REFERENCE_ATTACHMENT'); continue;
            }
            if (attachment.size > MAX_ARCHIVE_BYTES) fail('MESSAGE_TOO_LARGE');
            await this.client.consumeAttachmentSource(id, attachment.id,
              (bytes, expectedSize) => captureArchivePart(this.accountId, archiveId, attachment.id, bytes, { expectedSize }));
          }
        } catch (error) {
          this.active(); markArchiveParseFailure(this.accountId, archiveId, 'ATTACHMENT_CAPTURE_FAILED'); throw error;
        }
        email.hasAttachments = attachments.length > 0;
        this.active();
        return { id, email, archiveId, attachments: attachments.map(a => ({ filename: a.name ?? 'attachment', mimeType: a.contentType ?? 'application/octet-stream',
          sizeBytes: a.size, contentId: a.contentId, providerAttachmentId: a.id })) };
      }, error => error instanceof GraphSyncError ? error.reason : error instanceof BlobError ?
        error.code === 'BLOB_TOO_LARGE' ? 'MESSAGE_TOO_LARGE' : error.code === 'BLOB_TRUNCATED' ? 'TRUNCATED_MESSAGE' : undefined : undefined));
    }
    return records;
  }

  private commitPage(job: VersionedGraphJob, folderId: string, stored: VersionedCursor | null, cursor: GraphCursor, records: Fetched[], done: boolean): Pick<GraphSyncResult, 'messagesAdded' | 'messagesDeleted' | 'labelsChanged'> {
    const result = { messagesAdded: 0, messagesDeleted: 0, labelsChanged: 0 };
    const state = { ...job.state, index: job.state.index + Number(done) };
    if (state.index >= state.folders.length) state.phase = 'ready';
    // Reused delta links still belong to this newly observed inventory cycle.
    // Publish its generation with the same fenced page, including pending/retry state.
    commitFolderPage(this.accountId, folderId, stored?.revision ?? 0, { ...cursor, cycle: job.state.cycle }, () => {
      this.active(); writeGraphJob(this.accountId, job.revision, state);
      const db = getDatabase();
      for (const record of records) {
        if (record.suppressed || isSourcePurged({ accountId: this.accountId, folderId, epoch: 'immutable', remoteId: record.id })) continue;
        resolveSyncItem({ accountId: this.accountId, folderId, epoch: 'immutable', remoteId: record.id }, record.email ? 'stored' : 'absent');
        const old = getEmailByProviderMessageId(this.accountId, record.id);
        if (!record.email) {
          const present = db.prepare('SELECT 1 FROM message_sources WHERE account_id=? AND folder_id=? AND remote_id=? AND present=1')
            .get(this.accountId, folderId, record.id);
          if (record.deleted) db.prepare('UPDATE message_sources SET present=0 WHERE account_id=? AND remote_id=?').run(this.accountId, record.id);
          else db.prepare('UPDATE message_sources SET present=0 WHERE account_id=? AND folder_id=? AND remote_id=?').run(this.accountId, folderId, record.id);
          if (present) result.messagesDeleted++;
          continue;
        }
        const email = upsertEmail(record.email);
        commitSourceArchive(this.accountId, record.archiveId!, email.id);
        if (!old) result.messagesAdded++;
        else if (JSON.stringify([old.labels, old.flags]) !== JSON.stringify([email.labels, email.flags])) result.labelsChanged++;
        const before = getAttachmentsByEmailId(email.id);
        const attachments = record.attachments!.map(a => ({ ...a, contentId: a.contentId ?? before.find(old => old.providerAttachmentId === a.providerAttachmentId)?.contentId }));
        const shape = (a: Attachment) => [a.providerAttachmentId, a.filename, a.mimeType, a.sizeBytes, a.contentId ?? null];
        if (JSON.stringify(before.map(shape)) !== JSON.stringify(attachments.map(shape))) upsertAttachmentsForEmail(email.id, attachments);
        db.prepare('UPDATE message_sources SET present=0 WHERE account_id=? AND email_id=?').run(this.accountId, email.id);
        upsertMessageSource({ accountId: this.accountId, folderId, epoch: 'immutable', remoteId: record.id, emailId: email.id, present: true });
      }
      if (state.phase === 'ready' && !hasSyncFailures(this.accountId)) updateSyncState({ accountId: this.accountId, syncState: { lastSyncAt: new Date().toISOString() } });
    });
    return result;
  }
  private resetCursor(job: VersionedGraphJob, folderId: string, stored: VersionedCursor | null): void {
    const until = getDatabase().prepare('SELECT COALESCE(MAX(email_id),0) id FROM message_sources WHERE account_id=? AND folder_id=?')
      .get(this.accountId, folderId) as { id: number };
    this.commitPage(job, folderId, stored, { kind: 'graph', link: graphDeltaUrl(folderId), phase: 'next', identity: 'immutable', cycle: job.state.cycle,
      reconcile: { afterId: 0, untilId: until.id } }, [], false);
  }
  async run(options: GraphSyncOptions = {}): Promise<GraphSyncResult> {
    const { maxMessages = 1000, maxPages = 10 } = options;
    if (!Number.isSafeInteger(maxMessages) || maxMessages < 1 || maxMessages > 100000 ||
        !Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 100) fail('INVALID_LIMIT');
    return runAccountSync(this.accountId, async () => {
      this.active();
      const client = typeof this.source === 'function' ? await this.source() : this.source;
      this.active();
      this.client = client.bindArchiveAccount(this.accountId);
      const result = await this.runPages(options);
      await rebuildMessageEvidence(this.accountId);
      return result;
    }, options);
  }
  private async runPages({ maxMessages = 1000, maxPages = 10, forceInitial = false }: GraphSyncOptions): Promise<GraphSyncResult> {
    if (!Number.isSafeInteger(maxMessages) || maxMessages < 1 || maxMessages > 100000 || !Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 100) fail('INVALID_LIMIT');
    this.active(); let job = readGraphJob(this.accountId);
    if (job && !job.state.archiveVersion) forceInitial = true;
    const syncType = !job || job.state.phase === 'migrate' || forceInitial ? 'initial' : 'delta';
    if (!job) {
      const until = getDatabase().prepare('SELECT COALESCE(MAX(id),0) id FROM emails WHERE account_id=?').get(this.accountId) as { id: number };
      const state: GraphJob = { archiveVersion: 1, phase: until.id ? 'migrate' : 'discover', cycle: randomUUID(), migrationAfter: 0, migrationUntil: until.id,
        queue: [{ parentId: null }], seen: [], folders: [], index: 0, reset: false };
      commitGraphJob(this.accountId, 0, state, () => updateSyncState({ accountId: this.accountId, syncState: {} }));
    } else if (job.state.phase !== 'migrate' && (job.state.phase === 'ready' || forceInitial)) {
      commitGraphJob(this.accountId, job.revision, this.newCycle(job.state, forceInitial), () => undefined);
    }
    const result: GraphSyncResult = { messagesAdded: 0, messagesDeleted: 0, labelsChanged: 0, messagesProcessed: 0,
      caughtUp: false, phase: 'discover', syncType, syncedAt: new Date().toISOString(), deltaLink: '', foldersCompleted: 0, foldersTotal: 0 };
    const resetFolders = new Set<string>();
    for (let page = 0; page < maxPages && result.messagesProcessed < maxMessages; page++) {
      job = readGraphJob(this.accountId)!; this.active();
      if (job.state.phase === 'ready') break;
      const limit = Math.min(100, maxMessages - result.messagesProcessed);
      if (job.state.phase === 'migrate') { result.messagesProcessed += await this.migrate(job, limit); continue; }
      if (job.state.phase === 'discover') { await this.discover(job); continue; }
      const folderId = job.state.folders[job.state.index]; if (!folderId) fail('FOLDER_QUEUE_INVALID');
      let stored = getFolderCursor(this.accountId, folderId);
      if (stored && stored.cursor.kind !== 'graph') fail('WRONG_CURSOR_KIND');
      let cursor = stored?.cursor as GraphCursor | undefined;
      if (!cursor?.identity || (job.state.reset && cursor.cycle !== job.state.cycle)) {
        this.resetCursor(job, folderId, stored); continue;
      }
      let records: Fetched[]; let next: GraphCursor; let done: boolean;
      const retries = pendingSyncRetries(this.accountId, folderId, 'immutable', limit);
      if (retries.length) {
        records = await this.fetch(retries.map(item => item.remoteId), folderId); next = cursor; done = false;
      } else if (cursor.phase === 'delta' && cursor.reconcile && !cursor.pending) {
        const known = getDatabase().prepare(`SELECT DISTINCT email_id,remote_id FROM message_sources s
          WHERE account_id=? AND folder_id=? AND email_id>? AND email_id<=?
          AND NOT EXISTS (SELECT 1 FROM graph_historical_copies h WHERE h.account_id=s.account_id AND h.email_id=s.email_id)
          ORDER BY email_id LIMIT ?`)
          .all(this.accountId, folderId, cursor.reconcile.afterId, cursor.reconcile.untilId, limit) as Array<{ email_id: number; remote_id: string }>;
        records = await this.fetch(known.map(r => r.remote_id), folderId);
        done = known.length < limit || known.at(-1)?.email_id === cursor.reconcile.untilId;
        next = { ...cursor, reconcile: done ? undefined : { ...cursor.reconcile, afterId: known.at(-1)!.email_id } };
      } else {
        let pending = cursor.pending;
        if (!pending) {
          let response: Awaited<ReturnType<OutlookClient['getDelta']>>;
          try { response = await this.client.getDelta(folderId, cursor.link); }
          catch (error) {
            if (expired(error) && !resetFolders.has(folderId)) { this.resetCursor(job, folderId, stored); resetFolders.add(folderId); continue; }
            if (missing(error)) {
              const finished = job.state.index + 1 === job.state.folders.length;
              commitGraphJob(this.accountId, job.revision, { ...job.state, index: job.state.index + 1,
                phase: finished ? 'ready' : 'sync' }, () => {
                const db = getDatabase(); db.prepare('UPDATE graph_folder_inventory SET present=0 WHERE account_id=? AND folder_id=?').run(this.accountId, folderId);
                db.prepare('UPDATE message_sources SET present=0 WHERE account_id=? AND folder_id=?').run(this.accountId, folderId);
                resolveRetiredSyncItems(this.accountId, folderId);
                if (finished && !hasSyncFailures(this.accountId)) updateSyncState({ accountId: this.accountId, syncState: { lastSyncAt: new Date().toISOString() } });
              });
              continue;
            }
            throw error;
          }
          this.active();
          const nextLink = response['@odata.nextLink']; const deltaLink = response['@odata.deltaLink'];
          if (!Array.isArray(response.value) || Boolean(nextLink) === Boolean(deltaLink)) fail('INVALID_DELTA_PAGE');
          const link = validateGraphLink((nextLink ?? deltaLink)!, new URL(graphDeltaUrl(folderId)).pathname);
          if (nextLink && nextLink === cursor.link) fail('REPEATED_DELTA_PAGE');
          const ids = [...new Set(response.value.map(m => m.id))];
          if (ids.length > 10000 || ids.some(id => !id)) fail('INVALID_DELTA_IDS');
          pending = { ids, link, phase: nextLink ? 'next' : 'delta' };
          const checkpoint = { ...cursor, pending };
          this.commitPage(job, folderId, stored, checkpoint, [], false);
          // Preserve our exact pair of revisions; never combine stale work with a peer's newer revision.
          job = { ...job, revision: job.revision + 1 }; stored = { cursor: checkpoint, revision: stored!.revision + 1, updatedAt: '' };
          cursor = checkpoint;
        }
        records = await this.fetch(pending.ids.slice(0, limit), folderId);
        const remaining = pending.ids.slice(limit);
        next = remaining.length ? { ...cursor, pending: { ...pending, ids: remaining } }
          : { ...cursor, link: pending.link, phase: pending.phase, pending: undefined };
        done = !remaining.length && next.phase === 'delta' && !next.reconcile;
      }
      const counts = this.commitPage(job, folderId, stored, next, records, done);
      result.messagesProcessed += records.length; result.messagesAdded += counts.messagesAdded;
      result.messagesDeleted += counts.messagesDeleted; result.labelsChanged += counts.labelsChanged;
    }
    const final = readGraphJob(this.accountId)!.state;
    result.phase = final.phase; result.caughtUp = final.phase === 'ready' && !hasSyncFailures(this.accountId);
    result.foldersCompleted = final.index; result.foldersTotal = final.folders.length;
    return result;
  }
  async initialSync(maxMessages = 1000): Promise<GraphSyncResult> { return this.run({ maxMessages }); }
  async deltaSync(_legacyDeltaLink?: string): Promise<GraphSyncResult> { return this.run(); }
}
export function createOutlookSync(client: OutlookClient | (() => Promise<OutlookClient>), accountId: number): OutlookSync { return new OutlookSync(client, accountId); }
