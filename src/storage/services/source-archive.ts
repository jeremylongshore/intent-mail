import { getDatabase } from '../database.js';
import { storeBlob, readBlob, BlobError, type BlobReference } from '../blob-store.js';
import { assertSyncLease, currentSyncSignal } from '../../sync/account-lease.js';
import { guardAccount, guardStorageCapability, guardResource } from '../../security/storage-scope.js';
import { AccessDeniedError } from '../../security/access.js';
import { requireIngestionPolicy } from '../../security/content-policy.js';
import { assertSourceNotPurged } from '../purge-state.js';

export interface SourceIdentity { accountId: number; folderId: string; epoch: string; remoteId: string }
interface SourceRow {
  id: number; account_id: number; folder_id: string; epoch: string; remote_id: string; sha256: string; size_bytes: number;
  provenance: 'provider-original' | 'reconstructed'; parse_status: 'pending' | 'parsed' | 'failed';
  diagnostic: 'MIME_PARSE_FAILED' | 'INVALID_MESSAGE_METADATA' | 'ATTACHMENT_CAPTURE_FAILED' | null; email_id: number | null;
}
interface PartRow { part_id: string; sha256: string | null; size_bytes: number | null; unavailable_reason: string | null }
function writable(accountId: number): void {
  guardAccount(accountId); guardStorageCapability('sync'); requireIngestionPolicy(accountId); assertSyncLease(accountId);
}
function source(accountId: number, id: number): SourceRow {
  guardAccount(accountId); guardStorageCapability('read');
  const row = getDatabase().prepare('SELECT * FROM archive_sources WHERE account_id=? AND id=?').get(accountId, id) as SourceRow | undefined;
  if (!row) throw new AccessDeniedError(); return row;
}
function reference(row: { sha256: string; size_bytes: number }): BlobReference { return { sha256: row.sha256, size: row.size_bytes }; }

/** Preserve the provider's complete response before MIME parsing. Parse failures retain this record. */
export async function captureOriginal(identity: SourceIdentity, bytes: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, options: {
  expectedSize?: number; maxBytes?: number; provenance?: SourceRow['provenance']; signal?: AbortSignal;
} = {}): Promise<number> {
  const { accountId, folderId, epoch, remoteId } = identity;
  writable(accountId);
  if (![folderId, remoteId].every(v => typeof v === 'string' && v.length > 0 && v.length <= 2048) || typeof epoch !== 'string' || epoch.length > 2048) throw new BlobError('BLOB_INVALID');
  assertSourceNotPurged(identity);
  const signal = options.signal ?? currentSyncSignal();
  let sourceId: number | undefined;
  await storeBlob(bytes, { ...options, signal, check: () => writable(accountId), commit: (blob, publishBytes) => {
    sourceId = getDatabase().transaction(() => {
      writable(accountId); assertSourceNotPurged(identity); signal?.throwIfAborted();
      publishBytes();
      getDatabase().prepare(`INSERT OR IGNORE INTO archive_sources(account_id,folder_id,epoch,remote_id,sha256,size_bytes,provenance,captured_at)
        VALUES(?,?,?,?,?,?,?,?)`).run(accountId, folderId, epoch, remoteId, blob.sha256, blob.size, options.provenance ?? 'provider-original', Date.now());
      const row = getDatabase().prepare(`SELECT id,provenance FROM archive_sources WHERE account_id=? AND folder_id=? AND epoch=? AND remote_id=? AND sha256=?`)
        .get(accountId, folderId, epoch, remoteId, blob.sha256) as { id: number; provenance: string };
      if (row.provenance !== (options.provenance ?? 'provider-original')) throw new BlobError('BLOB_INVALID');
      writable(accountId); signal?.throwIfAborted();
      return row.id;
    }).immediate();
  } });
  if (sourceId === undefined) throw new BlobError('BLOB_UNAVAILABLE');
  return sourceId;
}

/** Capture decoded attachment bytes; filenames never contribute to a storage path. */
export async function captureArchivePart(accountId: number, sourceId: number, partId: string,
  bytes: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, options: { expectedSize?: number; maxBytes?: number; signal?: AbortSignal } = {}): Promise<void> {
  writable(accountId); source(accountId, sourceId);
  if (!partId || partId.length > 2048) throw new BlobError('BLOB_INVALID');
  const signal = options.signal ?? currentSyncSignal();
  await storeBlob(bytes, { ...options, signal, check: () => { writable(accountId); source(accountId, sourceId); }, commit: (blob, publishBytes) => {
    getDatabase().transaction(() => {
      writable(accountId); source(accountId, sourceId); signal?.throwIfAborted();
      const old = getDatabase().prepare('SELECT sha256,size_bytes FROM archive_parts WHERE source_id=? AND part_id=?').get(sourceId, partId) as
        { sha256: string | null; size_bytes: number | null } | undefined;
      // The same part of the same immutable original cannot silently change contents.
      if (old?.sha256 && (old.sha256 !== blob.sha256 || old.size_bytes !== blob.size)) throw new BlobError('BLOB_CORRUPT');
      publishBytes();
      getDatabase().prepare(`INSERT INTO archive_parts(source_id,part_id,sha256,size_bytes) VALUES(?,?,?,?)
        ON CONFLICT(source_id,part_id) DO UPDATE SET sha256=excluded.sha256,size_bytes=excluded.size_bytes,unavailable_reason=NULL`)
        .run(sourceId, partId, blob.sha256, blob.size);
      writable(accountId); signal?.throwIfAborted();
    }).immediate();
  } });
}

/** A reference/link attachment is not an empty file. Preserve its explicit lack of bytes. */
export function markArchivePartUnavailable(accountId: number, sourceId: number, partId: string,
  reason: 'REFERENCE_ATTACHMENT' | 'PROVIDER_UNAVAILABLE' | 'TOO_LARGE'): void {
  getDatabase().transaction(() => {
    writable(accountId); source(accountId, sourceId);
    if (!partId || partId.length > 2048) throw new BlobError('BLOB_INVALID');
    getDatabase().prepare(`INSERT INTO archive_parts(source_id,part_id,unavailable_reason) VALUES(?,?,?)
      ON CONFLICT(source_id,part_id) DO NOTHING`).run(sourceId, partId, reason);
    writable(accountId);
  }).immediate();
}

export function markArchiveParseFailure(accountId: number, sourceId: number, diagnostic: NonNullable<SourceRow['diagnostic']>): void {
  getDatabase().transaction(() => {
    writable(accountId); source(accountId, sourceId);
    getDatabase().prepare("UPDATE archive_sources SET parse_status='failed',diagnostic=? WHERE account_id=? AND id=? AND parse_status<>'parsed'")
      .run(diagnostic, accountId, sourceId);
    writable(accountId);
  }).immediate();
}

/** Must share the transaction which commits parsed content and its source cursor. */
export function commitSourceArchive(accountId: number, sourceId: number, emailId: number): void {
  writable(accountId); const row = source(accountId, sourceId); const db = getDatabase();
  if (!db.inTransaction) throw new Error('Archive binding requires a page transaction');
  if (!db.prepare('SELECT 1 FROM emails WHERE account_id=? AND id=?').get(accountId, emailId)) throw new AccessDeniedError();
  readOriginal(accountId, sourceId);
  const parts = db.prepare('SELECT * FROM archive_parts WHERE source_id=?').all(sourceId) as PartRow[];
  for (const part of parts) if (part.sha256 !== null) readBlob({ sha256: part.sha256, size: part.size_bytes! }, () => writable(accountId));
  if (row.email_id !== null && row.email_id !== emailId) throw new BlobError('BLOB_INVALID');
  db.prepare("UPDATE archive_sources SET email_id=?,parse_status='parsed',diagnostic=NULL WHERE account_id=? AND id=?").run(emailId, accountId, sourceId);
  // Replaying an older byte version can make it current again. Source insertion order
  // cannot represent that transition; retain every version and bind the current one explicitly.
  db.prepare('UPDATE emails SET current_source_id=? WHERE account_id=? AND id=?').run(sourceId, accountId, emailId);
  writable(accountId);
}

export function readOriginal(accountId: number, sourceId: number): Buffer {
  const row = source(accountId, sourceId);
  return readBlob(reference(row), () => { source(accountId, sourceId); });
}

/** Bounded transport chunks retain the hash of the entire verified original. */
export function readOriginalChunk(accountId: number, sourceId: number, options: { offset?: number; limit?: number } = {}) {
  const row = source(accountId, sourceId); const { offset = 0, limit = 262144 } = options;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > row.size_bytes || !Number.isSafeInteger(limit) || limit < 1 || limit > 1048576) throw new RangeError('Invalid original range');
  const bytes = readOriginal(accountId, sourceId); const end = Math.min(bytes.length, offset + limit);
  return { sourceId, accountId, sha256: row.sha256, size: row.size_bytes, provenance: row.provenance, offset,
    content: bytes.subarray(offset, end).toString('base64'), nextOffset: end < bytes.length ? end : null };
}
export function readArchivePart(accountId: number, sourceId: number, partId: string): Buffer {
  source(accountId, sourceId);
  const row = getDatabase().prepare('SELECT * FROM archive_parts WHERE source_id=? AND part_id=?').get(sourceId, partId) as PartRow | undefined;
  if (!row?.sha256) throw new BlobError('BLOB_UNAVAILABLE');
  return readBlob({ sha256: row.sha256, size: row.size_bytes! }, () => { source(accountId, sourceId); });
}

/** Local retrieval uses the current committed binding, never insertion order or an evictable cache path. */
export function hasPreservedSource(emailId: number): boolean {
  guardStorageCapability('read'); guardResource('email', emailId);
  return !!getDatabase().prepare(`SELECT 1 FROM emails e JOIN archive_sources s ON s.id=e.current_source_id AND s.account_id=e.account_id
    WHERE e.id=? AND s.email_id=e.id AND s.parse_status='parsed'`).get(emailId);
}

export function readPreservedAttachment(emailId: number, partId: string): Buffer | null {
  guardStorageCapability('read'); guardResource('email', emailId);
  const row = getDatabase().prepare(`SELECT s.id,s.account_id FROM emails e
    JOIN archive_sources s ON s.id=e.current_source_id AND s.account_id=e.account_id AND s.email_id=e.id
    JOIN archive_parts p ON p.source_id=s.id WHERE e.id=? AND s.parse_status='parsed' AND p.part_id=?`).get(emailId, partId) as
    { id: number; account_id: number } | undefined;
  if (row) return readArchivePart(row.account_id, row.id, partId);
  // A legacy Graph attachment can acquire an immutable provider ID while its
  // preserved bytes correctly keep the original part key. Never rename bytes.
  const aliases = getDatabase().prepare(`SELECT s.id,s.account_id,p.part_id FROM emails e
    JOIN archive_sources s ON s.id=e.current_source_id AND s.account_id=e.account_id AND s.email_id=e.id
    JOIN archive_parts p ON p.source_id=s.id
    WHERE e.id=? AND s.parse_status='parsed' AND p.part_id IN (
      SELECT source_id FROM graph_id_aliases WHERE account_id=e.account_id AND email_id=e.id AND resource_type='attachment' AND immutable_id=?
      UNION SELECT source_id FROM graph_recovery_aliases WHERE account_id=e.account_id AND email_id=e.id AND resource_type='attachment' AND immutable_id=?
    ) LIMIT 2`).all(emailId, partId, partId) as
    Array<{ id: number; account_id: number; part_id: string }>;
  if (aliases.length > 1) throw new BlobError('BLOB_INVALID');
  return aliases.length ? readArchivePart(aliases[0].account_id, aliases[0].id, aliases[0].part_id) : null;
}

/** Availability is verified on demand, never inferred from a database hash or parse status. */
export function inspectSourceArchive(accountId: number, sourceId: number) {
  const row = source(accountId, sourceId);
  const availability = (read: () => Buffer) => {
    try { read(); return 'available' as const; }
    catch (error) { if (error instanceof BlobError) return error.code === 'BLOB_CORRUPT' ? 'corrupt' as const : 'missing' as const; throw error; }
  };
  const parts = getDatabase().prepare('SELECT * FROM archive_parts WHERE source_id=? ORDER BY part_id').all(sourceId) as PartRow[];
  return { id: row.id, accountId, folderId: row.folder_id, epoch: row.epoch, remoteId: row.remote_id,
    sha256: row.sha256, size: row.size_bytes, provenance: row.provenance, parseStatus: row.parse_status, diagnostic: row.diagnostic,
    availability: availability(() => readOriginal(accountId, sourceId)),
    parts: parts.map(p => ({ partId: p.part_id, sha256: p.sha256, size: p.size_bytes, reason: p.unavailable_reason,
      availability: p.sha256 ? availability(() => readArchivePart(accountId, sourceId, p.part_id)) : 'unavailable' as const })) };
}

export function listSourceArchives(accountId: number, options: { afterId?: number; limit?: number; emailId?: number } = {}) {
  guardAccount(accountId); guardStorageCapability('read');
  const { afterId = 0, limit = 100, emailId } = options;
  if (!Number.isSafeInteger(afterId) || afterId < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500 ||
      emailId !== undefined && (!Number.isSafeInteger(emailId) || emailId < 1)) throw new RangeError('Invalid archive list limits');
  const rows = getDatabase().prepare('SELECT id FROM archive_sources WHERE account_id=? AND id>? AND (? IS NULL OR email_id=?) ORDER BY id LIMIT ?')
    .all(accountId, afterId, emailId ?? null, emailId ?? null, limit + 1) as { id: number }[];
  const coverage = getDatabase().prepare(`SELECT COUNT(*) AS normalizedEmails,
    COALESCE(SUM(NOT EXISTS(SELECT 1 FROM archive_sources s WHERE s.account_id=e.account_id AND s.email_id=e.id AND s.parse_status='parsed')),0) AS withoutPreservedSource
    FROM emails e WHERE e.account_id=?`).get(accountId) as { normalizedEmails: number; withoutPreservedSource: number };
  return { items: rows.slice(0, limit).map(row => inspectSourceArchive(accountId, row.id)), nextAfterId: rows.length > limit ? rows[limit - 1].id : null,
    coverage: { ...coverage, blobIntegrity: 'see-item-availability' as const } };
}
