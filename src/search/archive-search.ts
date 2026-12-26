/** Durable, grant-scoped metadata snapshots. No provider calls or body copies. */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { getDatabase } from '../storage/database.js';
import { requireAccess, requireAccount, AccessDeniedError } from '../security/access.js';
import { EmailSearchFiltersSchema, type EmailFlag, type EmailAddress } from '../types/email.js';
import { compileSearch } from './filter-to-sql.js';

export const SNAPSHOT_LIMITS = Object.freeze({ lifetimeMs: 600_000, rows: 100_000, bytes: 64 * 1024 * 1024,
  totalBytes: 128 * 1024 * 1024, itemBytes: 65_536, sourcesPerMessage: 256, perGrant: 4, total: 32 });
export const ArchiveSearchInputSchema = EmailSearchFiltersSchema.extend({
  limit: z.number().int().min(1).max(100).optional(), offset: z.number().int().min(0).max(100000).optional(),
  cursor: z.string().max(128).optional(),
}).strict();
export type ArchiveSearchInput = z.input<typeof ArchiveSearchInputSchema>;
export interface SourceReference { folderId: string; folderName: string; epoch: string; remoteId: string; present: boolean; cursorRevision: number | null; observedAt: string | null }
export interface SearchHit {
  id: number; accountId: number; localRef: string; available: boolean;
  providerMessageId?: string; threadId?: string; from?: EmailAddress; to?: EmailAddress[];
  subject?: string; snippet?: string; date?: string; flags?: EmailFlag[]; labels?: string[];
  hasAttachments?: boolean; sources?: SourceReference[];
}
export interface ArchiveSearchPage {
  schemaVersion: 1; emails: SearchHit[]; total: number; hasMore: boolean; limit: number; offset: number;
  snapshotId: string; snapshotAt: string; expiresAt: string; nextCursor?: string;
  freshness: { lastSyncAt: string | null; observedFolders: number; selectedFolders: number };
}
interface Snapshot { id: string; grant_id: string; account_id: number; secret: string; created_at: number; expires_at: number; page_size: number; total: number; freshness: string }
function failure(message: string, code = 'SEARCH_BUDGET_EXCEEDED'): never { throw Object.assign(new Error(message), { code }); }
function archiveId(): string { return (getDatabase().prepare('SELECT archive_id FROM archive_identity WHERE singleton=1').get() as { archive_id: string }).archive_id; }
function reference(archive: string, account: number, id: number): string { return `intentmail://${archive}/accounts/${account}/messages/${id}`; }
function mac(snapshot: Snapshot, position: number): string { return createHmac('sha256', snapshot.secret).update(`${snapshot.id}:${position}:${snapshot.page_size}`).digest('base64url'); }
function cursor(snapshot: Snapshot, position: number): string { return `imq1_${snapshot.id}_${position}_${mac(snapshot, position)}`; }
function readCursor(value: string, account: number, grant: string): { snapshot: Snapshot; position: number } {
  const match = /^imq1_([a-f0-9]{32})_(0|[1-9]\d{0,5})_([A-Za-z0-9_-]{43})$/.exec(value);
  if (!match) failure('Invalid or expired search cursor', 'INVALID_CURSOR');
  const snapshot = getDatabase().prepare('SELECT * FROM search_snapshots WHERE id=? AND grant_id=? AND account_id=?')
    .get(match[1], grant, account) as Snapshot | undefined;
  if (!snapshot || snapshot.expires_at <= Date.now()) failure('Invalid or expired search cursor', 'INVALID_CURSOR');
  const position = Number(match[2]);
  if (position >= snapshot.total || !timingSafeEqual(Buffer.from(match[3]), Buffer.from(mac(snapshot, position)))) failure('Invalid or expired search cursor', 'INVALID_CURSOR');
  return { snapshot, position };
}
/** Expired results cannot be read; lazy cleanup runs on every search request. */
export function cleanupSearchSnapshots(): void {
  const db = getDatabase();
  const stale = 'expires_at <= ? OR grant_id IN (SELECT id FROM access_grants WHERE revoked_at IS NOT NULL OR expires_at <= ?)';
  const now = Date.now();
  if (db.prepare('SELECT 1 FROM search_snapshots WHERE ' + stale + ' LIMIT 1').get(now, now)) {
    db.prepare('DELETE FROM search_snapshots WHERE ' + stale).run(now, now);
  }
}
function createSnapshot(input: ArchiveSearchInput, account: number, grant: string) {
  const compiled = compileSearch({ ...input, accountId: account, limit: input.limit ?? 50, offset: 0 });
  const db = getDatabase();
  const collect = db.transaction((probe: boolean) => {
    // A new search replaces this grant's oldest continuations instead of failing until they expire. An evicted cursor
    // reports INVALID_CURSOR. If collection fails, the transaction rolls back and every earlier cursor survives.
    if (!probe) db.prepare(`DELETE FROM search_snapshots WHERE id IN (SELECT id FROM search_snapshots WHERE grant_id=?
      ORDER BY created_at DESC,rowid DESC LIMIT -1 OFFSET ?)`).run(grant, SNAPSHOT_LIMITS.perGrant - 1);
    const count = db.prepare('SELECT COUNT(*) AS total, COALESCE(SUM(bytes),0) AS bytes FROM search_snapshots')
      .get() as { total: number; bytes: number };
    // A one-page probe stores nothing, so only a durable snapshot needs a slot.
    if (!probe && count.total >= SNAPSHOT_LIMITS.total) failure('Search snapshot capacity reached; retry after expiry');
    const freshness = db.prepare(`SELECT last_sync_at AS lastSyncAt,
      (SELECT COUNT(*) FROM sync_cursors WHERE account_id=accounts.id) AS observedFolders,
      (SELECT COUNT(*) FROM mail_folders WHERE account_id=accounts.id AND selected=1) AS selectedFolders
      FROM accounts WHERE id=?`).get(account);
    const snapshot: Snapshot = { id: randomBytes(16).toString('hex'), grant_id: grant, account_id: account, secret: randomBytes(32).toString('hex'),
      created_at: Date.now(), expires_at: Date.now() + SNAPSHOT_LIMITS.lifetimeMs, page_size: input.limit ?? 50, total: 0, freshness: JSON.stringify(freshness) };
    // Metadata only. Oversized projections fail atomically, never truncate the matching set.
    const rows = db.prepare(`SELECT e.id,e.account_id,e.provider_message_id,e.thread_id,e.from_address,e.from_name,
      e.to_addresses,e.subject,substr(COALESCE(e.snippet,e.body_text,''),1,320) AS snippet,e.date,e.flags,e.labels,e.has_attachments
      FROM emails e WHERE ${compiled.whereClause} ORDER BY julianday(e.date) DESC,e.id DESC LIMIT ?`)
      .iterate(...compiled.params, probe ? snapshot.page_size + 1 : SNAPSHOT_LIMITS.rows + 1);
    const sources = db.prepare(`SELECT s.folder_id AS folderId,f.display_name AS folderName,s.epoch,s.remote_id AS remoteId,s.present,
      c.revision AS cursorRevision,c.updated_at AS observedAt FROM message_sources s JOIN mail_folders f
      ON f.account_id=s.account_id AND f.folder_id=s.folder_id LEFT JOIN sync_cursors c ON c.account_id=s.account_id AND c.folder_id=s.folder_id
      WHERE s.account_id=? AND s.email_id=? ORDER BY s.folder_id,s.epoch,s.remote_id LIMIT ?`);
    const insert = db.prepare('INSERT INTO search_snapshot_items(snapshot_id,position,email_id,payload) VALUES(?,?,?,?)');
    const archive = archiveId(); let bytes = 0;
    const buffered: { id: number; payload: string }[] = [];
    for (const raw of rows) {
      if (probe && snapshot.total === snapshot.page_size) return null;
      if (snapshot.total >= SNAPSHOT_LIMITS.rows) failure('Search result budget exceeded; narrow the query');
      const r = raw as { id: number; provider_message_id: string; thread_id: string | null; from_address: string; from_name: string | null;
        to_addresses: string; subject: string; snippet: string; date: string; flags: string; labels: string; has_attachments: number };
      const membership = sources.all(account, r.id, SNAPSHOT_LIMITS.sourcesPerMessage + 1) as Array<Omit<SourceReference, 'present'> & { present: number }>;
      if (membership.length > SNAPSHOT_LIMITS.sourcesPerMessage) failure('Search source membership budget exceeded');
      const hit: SearchHit = { id: r.id, accountId: account, localRef: reference(archive, account, r.id), available: true,
        providerMessageId: r.provider_message_id, threadId: r.thread_id ?? undefined, from: { address: r.from_address, name: r.from_name ?? undefined },
        to: JSON.parse(r.to_addresses), subject: r.subject, snippet: r.snippet, date: r.date, flags: r.flags.split(',').filter(Boolean) as EmailFlag[],
        labels: JSON.parse(r.labels), hasAttachments: !!r.has_attachments,
        sources: membership.map(s => ({ ...s, present: !!s.present })),
      };
      const payload = JSON.stringify(hit); const size = Buffer.byteLength(payload);
      bytes += size;
      if (size > SNAPSHOT_LIMITS.itemBytes || bytes > SNAPSHOT_LIMITS.bytes || bytes + count.bytes > SNAPSHOT_LIMITS.totalBytes) failure('Search metadata budget exceeded; narrow the query');
      if (snapshot.total % 128 === 0) { requireAccess('read'); requireAccount(account); }
      buffered.push({ id: r.id, payload }); snapshot.total++;
    }
    if (probe) return { snapshot, inline: buffered.map(row => JSON.parse(row.payload) as SearchHit) };
    db.prepare('INSERT INTO search_snapshots(id,grant_id,account_id,secret,created_at,expires_at,page_size,freshness) VALUES(?,?,?,?,?,?,?,?)')
      .run(snapshot.id, grant, account, snapshot.secret, snapshot.created_at, snapshot.expires_at, snapshot.page_size, snapshot.freshness);
    // better-sqlite3 forbids writes while an iterator is active. The buffer is
    // bounded by the serialized metadata budget and is committed atomically.
    buffered.forEach((row, position) => insert.run(snapshot.id, position, row.id, row.payload));
    db.prepare('UPDATE search_snapshots SET total=?,bytes=? WHERE id=?').run(snapshot.total, bytes, snapshot.id);
    requireAccess('read'); requireAccount(account);
    return { snapshot, inline: undefined };
  });
  // Read a one-page result in a single read transaction. A continuation needs
  // a new writer transaction and must collect its entire result under that lock.
  return collect(true) ?? collect.immediate(false)!;
}
export function searchArchivePage(args: ArchiveSearchInput): ArchiveSearchPage {
  const grant = requireAccess('read'); const account = requireAccount(args.accountId);
  const input = ArchiveSearchInputSchema.parse(args);
  cleanupSearchSnapshots();
  let snapshot: Snapshot; let position: number; let inline: SearchHit[] | undefined;
  if (input.cursor) {
    if (Object.keys(input).some(key => !['cursor', 'accountId', 'limit'].includes(key))) failure('A cursor pins its original filters; send cursor and account only', 'INVALID_CURSOR');
    ({ snapshot, position } = readCursor(input.cursor, account, grant.id));
    if (input.limit !== undefined && input.limit !== snapshot.page_size) failure('A cursor pins its page size', 'INVALID_CURSOR');
  } else { ({ snapshot, inline } = createSnapshot(input, account, grant.id)); position = input.offset ?? 0; }
  const archive = archiveId();
  const rows = inline ? [] : getDatabase().prepare('SELECT email_id,payload FROM search_snapshot_items WHERE snapshot_id=? AND position>=? ORDER BY position LIMIT ?')
    .all(snapshot.id, position, snapshot.page_size) as { email_id: number; payload: string | null }[];
  const emails = inline ? inline.slice(position, position + snapshot.page_size) : rows.map(r => r.payload ? JSON.parse(r.payload) as SearchHit : { id: r.email_id, accountId: account, localRef: reference(archive, account, r.email_id), available: false });
  const next = position + emails.length; const hasMore = next < snapshot.total;
  // A one-page response never hands out a continuation and needs no durable cache.
  if (!inline && !input.cursor && !hasMore) getDatabase().prepare('DELETE FROM search_snapshots WHERE id=?').run(snapshot.id);
  requireAccess('read'); if (requireAccount(account) !== snapshot.account_id) throw new AccessDeniedError();
  return { schemaVersion: 1, emails, total: snapshot.total, hasMore, limit: snapshot.page_size, offset: position,
    snapshotId: snapshot.id, snapshotAt: new Date(snapshot.created_at).toISOString(), expiresAt: new Date(snapshot.expires_at).toISOString(),
    nextCursor: hasMore ? cursor(snapshot, next) : undefined, freshness: JSON.parse(snapshot.freshness) };
}
