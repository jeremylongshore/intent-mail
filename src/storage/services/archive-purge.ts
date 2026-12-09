/** Preview-bound local erasure. No provider writes, arbitrary file paths or mail-bearing audit payloads. */
import { createHash, randomBytes } from 'node:crypto';
import { constants, openSync, closeSync, fsyncSync, unlinkSync, existsSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { z } from 'zod';
import { getDatabase } from '../database.js';
import { requireAccess, requireAccount, AccessDeniedError } from '../../security/access.js';
import { withAnalyticsArchive } from '../../analytics/archive-session.js';
import { runDuckDB } from '../../analytics/duckdb.js';
import { removeBlobObject } from '../blob-store.js';
import { assertPrivateStatePath } from '../private-state.js';
import { DATA_DIR } from '../../config.js';
import { sourceIdentityKey } from '../purge-state.js';
import { resetSyncFailure } from '../../sync/failure-policy.js';

const selectionSchema = z.object({
  emailIds: z.array(z.number().int().positive()).max(100).default([]),
  sourceIds: z.array(z.number().int().positive()).max(100).default([]),
}).strict();
export type PurgeSelection = z.input<typeof selectionSchema>;
type Selection = z.output<typeof selectionSchema>;
type Row = Record<string, unknown>;
interface Source extends Row { id: number; account_id: number; email_id: number | null; folder_id: string; epoch: string; remote_id: string; sha256: string; size_bytes: number }
interface Email extends Row { id: number; provider_message_id: string; deletion_backup_path: string | null }
interface Attachment extends Row { id: number; email_id: number; local_path: string | null }
interface Job { id: string; account_id: number; fingerprint: string; selection_json: string; summary_json: string; state: 'preview' | 'purging' | 'complete'; created_at: number; expires_at: number; started_at: number | null; completed_at: number | null }
interface Asset { kind: 'blob' | 'cache'; locator: string }
export class ArchivePurgeError extends Error {
  constructor(readonly code: string) { super(`Local archive purge requires attention (${code})`); }
}
const fail = (code: string): never => { throw new ArchivePurgeError(code); };
const idsSql = (ids: number[]) => ids.length ? ids.join(',') : 'NULL'; // Validated integer IDs only.
const cacheRoot = join(DATA_DIR, 'attachment-cache');
const managedCache = (path: string): boolean => dirname(path) === cacheRoot && /^[a-f0-9]{64}\.bin$/.test(basename(path));
function authorize(accountId: number): string { const grant = requireAccess('read', 'purge'); requireAccount(accountId); return grant.id; }
function durableDatabase() {
  const db = getDatabase();
  if (Number(db.pragma('synchronous', { simple: true })) < 2) fail('PURGE_DURABILITY_REQUIRED');
  return db;
}
function selection(input: PurgeSelection): Selection {
  const result = selectionSchema.parse(input);
  if (!result.emailIds.length && !result.sourceIds.length) fail('PURGE_EMPTY_SELECTION');
  for (const ids of [result.emailIds, result.sourceIds]) {
    if (!ids.every(Number.isSafeInteger)) fail('PURGE_INVALID_ID');
    if (new Set(ids).size !== ids.length) fail('PURGE_DUPLICATE_SELECTION'); ids.sort((a, b) => a - b);
  }
  return result;
}
function bounded<T>(rows: T[]): T[] { if (rows.length > 5000) fail('PURGE_SELECTION_TOO_LARGE'); return rows; }
function snapshot(accountId: number, input: Selection) {
  const db = getDatabase(); const emailSql = idsSql(input.emailIds); const sourceSql = idsSql(input.sourceIds);
  const emails = db.prepare(`SELECT * FROM emails WHERE account_id=? AND id IN (${emailSql}) ORDER BY id`).all(accountId) as Email[];
  const seeds = db.prepare(`SELECT * FROM archive_sources WHERE account_id=? AND id IN (${sourceSql}) ORDER BY id`).all(accountId) as Source[];
  if (emails.length !== input.emailIds.length || seeds.length !== input.sourceIds.length) throw new AccessDeniedError();
  if (seeds.some(s => s.email_id !== null && !input.emailIds.includes(s.email_id))) fail('PURGE_SELECT_BOUND_EMAIL');
  const backend = (db.prepare('SELECT backend FROM accounts WHERE id=?').get(accountId) as { backend: string }).backend;
  const membership = bounded(db.prepare(`SELECT * FROM message_sources WHERE account_id=? AND email_id IN (${emailSql})
    ORDER BY folder_id,epoch,remote_id LIMIT 5001`).all(accountId));
  // Include byte versions which failed parsing before a later version became an email.
  const sources = bounded(db.prepare(`SELECT s.* FROM archive_sources s WHERE s.account_id=? AND (
    s.email_id IN (${emailSql}) OR s.id IN (${sourceSql}) OR EXISTS (
      SELECT 1 FROM archive_sources seed WHERE seed.account_id=s.account_id AND seed.id IN (${sourceSql})
        AND seed.folder_id=s.folder_id AND seed.epoch=s.epoch AND seed.remote_id=s.remote_id)
    OR EXISTS (SELECT 1 FROM message_sources m WHERE m.account_id=s.account_id AND m.email_id IN (${emailSql})
      AND m.folder_id=s.folder_id AND m.epoch=s.epoch AND m.remote_id=s.remote_id)
    OR (?<>'imap' AND s.remote_id IN (SELECT provider_message_id FROM emails WHERE account_id=? AND id IN (${emailSql})))
  ) ORDER BY s.id LIMIT 5001`).all(accountId, backend, accountId) as Source[]);
  if (sources.some(s => s.email_id !== null && !input.emailIds.includes(s.email_id))) fail('PURGE_SELECT_RELATED_EMAILS');
  const allSourceSql = idsSql(sources.map(s => s.id));
  const parts = bounded(db.prepare(`SELECT * FROM archive_parts WHERE source_id IN (${allSourceSql}) ORDER BY source_id,part_id LIMIT 5001`).all()) as Array<Row & { sha256: string | null }>;
  const attachments = bounded(db.prepare(`SELECT * FROM attachments WHERE email_id IN (${emailSql}) ORDER BY id LIMIT 5001`).all()) as Attachment[];
  const history = bounded(db.prepare(`SELECT * FROM graph_historical_copies WHERE account_id=? AND
    (email_id IN (${emailSql}) OR canonical_email_id IN (${emailSql})) ORDER BY email_id LIMIT 5001`).all(accountId)) as Array<Row & { email_id: number; canonical_email_id: number }>;
  if (history.some(h => input.emailIds.includes(h.canonical_email_id) && !input.emailIds.includes(h.email_id))) fail('PURGE_SELECT_HISTORICAL_COPIES');
  const backups = bounded(db.prepare(`SELECT * FROM deletion_log WHERE account_id=? AND email_id IN (${emailSql}) ORDER BY id LIMIT 5001`).all(accountId)) as Array<Row & { backup_path: string | null }>;
  const aliases = bounded(db.prepare(`SELECT * FROM graph_id_aliases WHERE account_id=? AND email_id IN (${emailSql}) ORDER BY resource_type,source_id LIMIT 5001`).all(accountId)) as Array<Row & { resource_type: string; source_id: string; immutable_id: string }>;
  const recoveries = bounded(db.prepare(`SELECT * FROM graph_recovery_events WHERE account_id=? AND EXISTS
    (SELECT 1 FROM json_each(evidence_json,'$.before.rows') r WHERE json_extract(r.value,'$.id') IN (${emailSql})) ORDER BY plan_hash LIMIT 5001`).all(accountId)) as Array<Row & { plan_hash: string; evidence_json: string }>;
  const values = { emails, sources, parts, attachments, membership, history, backups, aliases, recoveries };
  const encoded = JSON.stringify(values); if (Buffer.byteLength(encoded) > 16 * 1024 * 1024) fail('PURGE_SELECTION_TOO_LARGE');
  const fingerprint = createHash('sha256').update(encoded).digest('hex');
  const hashes = new Set([...sources.map(s => s.sha256), ...parts.flatMap(p => p.sha256 ? [p.sha256] : [])]);
  const paths = new Set(attachments.flatMap(a => a.local_path ? [a.local_path] : []));
  const assets: Asset[] = [...hashes].map(locator => ({ kind: 'blob', locator }));
  for (const locator of paths) if (managedCache(locator)) assets.push({ kind: 'cache', locator });
  if (assets.length > 5000) fail('PURGE_SELECTION_TOO_LARGE');
  const backupPaths = new Set([...emails.map(e => e.deletion_backup_path), ...backups.map(b => b.backup_path)].filter(Boolean));
  const summary = { emailIds: input.emailIds, sourceIds: sources.map(s => s.id), attachmentIds: attachments.map(a => a.id),
    blobObjects: hashes.size, managedCacheFiles: assets.filter(a => a.kind === 'cache').length,
    retainedCopies: { knownStagingBackups: backupPaths.size, knownAttachmentExports: [...paths].filter(p => !managedCache(p)).length,
      expiry: null, otherExportsAndBackups: 'untracked', providerMail: 'unchanged' },
    derivedCaches: 'Account digest summaries are invalidated because they can include more than one message.',
    suppression: 'Selected source identities remain excluded from future local collection; retained canonical copies and provider mail are unchanged.',
    erasure: 'Logical archive removal; no forensic disk-erasure or external-copy deletion claim.' };
  return { ...values, assets, fingerprint, summary, backend };
}
function job(accountId: number, id: string): Job {
  authorize(accountId);
  if (!/^[a-f0-9]{32}$/.test(id)) throw new AccessDeniedError();
  const row = getDatabase().prepare('SELECT * FROM archive_purge_jobs WHERE account_id=? AND id=?').get(accountId, id) as Job | undefined;
  if (!row) throw new AccessDeniedError(); return row;
}
export function readArchivePurge(accountId: number, id: string) {
  const row = job(accountId, id);
  const assets = getDatabase().prepare('SELECT state,COUNT(*) AS count FROM archive_purge_assets WHERE job_id=? GROUP BY state ORDER BY state').all(id) as Array<{ state: string; count: number }>;
  return { id, accountId, state: row.state, fingerprint: row.fingerprint, createdAt: row.created_at, expiresAt: row.expires_at,
    startedAt: row.started_at, completedAt: row.completed_at, affected: JSON.parse(row.summary_json) as ReturnType<typeof snapshot>['summary'], assets };
}
/** Discover interrupted jobs after a restart without retaining or disclosing mail bodies. */
export function listArchivePurges(accountId: number, options: { afterId?: string; limit?: number; state?: Job['state'] } = {}) {
  authorize(accountId);
  const input = z.object({ afterId: z.string().regex(/^(?:[a-f0-9]{32})?$/).default(''), limit: z.number().int().min(1).max(100).default(20),
    state: z.enum(['preview', 'purging', 'complete']).default('purging') }).parse(options);
  const rows = getDatabase().prepare('SELECT * FROM archive_purge_jobs WHERE account_id=? AND state=? AND id>? ORDER BY id LIMIT ?')
    .all(accountId, input.state, input.afterId, input.limit + 1) as Job[];
  const items = rows.slice(0, input.limit).map(row => {
    const summary = JSON.parse(row.summary_json) as ReturnType<typeof snapshot>['summary'];
    return { id: row.id, state: row.state, createdAt: row.created_at, expiresAt: row.expires_at, startedAt: row.started_at, completedAt: row.completed_at,
      emailCount: summary.emailIds.length, sourceCount: summary.sourceIds.length };
  });
  return { accountId, items, nextAfterId: rows.length > input.limit ? items.at(-1)!.id : null };
}
export function previewArchivePurge(accountId: number, input: PurgeSelection) {
  const creator = authorize(accountId); const chosen = selection(input); const db = getDatabase();
  return db.transaction(() => {
    authorize(accountId); const plan = snapshot(accountId, chosen); const id = randomBytes(16).toString('hex'); const now = Date.now();
    db.prepare(`INSERT INTO archive_purge_jobs(id,account_id,creator_grant,fingerprint,selection_json,summary_json,state,created_at,expires_at)
      VALUES(?,?,?,?,?,?,'preview',?,?)`).run(id, accountId, creator, plan.fingerprint, JSON.stringify(chosen), JSON.stringify(plan.summary), now, now + 600000);
    return readArchivePurge(accountId, id);
  }).immediate();
}
/** Redact metadata for selected messages while preserving unrelated recovery evidence. */
function redactRecovery(encoded: string, emailIds: number[]): string {
  const evidence = JSON.parse(encoded) as { before: Record<string, Array<Row> | unknown>; mappings: Row[]; purgedEmailIds?: number[] };
  const keep = (row: Row) => !emailIds.includes(Number(row.email_id ?? row.emailId ?? row.id));
  for (const key of ['rows', 'attachments', 'sources', 'aliases']) {
    const values = evidence.before[key]; if (Array.isArray(values)) evidence.before[key] = values.filter(keep);
  }
  evidence.mappings = evidence.mappings.filter(keep);
  evidence.purgedEmailIds = [...new Set([...(evidence.purgedEmailIds ?? []), ...emailIds])].sort((a, b) => a - b);
  return JSON.stringify(evidence);
}
/** Durable first phase. A crash afterwards leaves an authorized resumable journal. */
export async function beginArchivePurge(accountId: number, id: string, confirmation: string) {
  authorize(accountId);
  return withAnalyticsArchive(async () => {
    const db = durableDatabase();
    return db.transaction(() => {
      const executor = authorize(accountId); const row = job(accountId, id);
      if (confirmation !== row.fingerprint || !/^[a-f0-9]{64}$/.test(confirmation)) fail('PURGE_CONFIRMATION_MISMATCH');
      if (row.state !== 'preview') return readArchivePurge(accountId, id);
      if (row.expires_at <= Date.now()) fail('PURGE_PREVIEW_EXPIRED');
      const chosen = selection(JSON.parse(row.selection_json)); const plan = snapshot(accountId, chosen);
      if (plan.fingerprint !== row.fingerprint) fail('PURGE_PREVIEW_STALE');
      const emailSql = idsSql(chosen.emailIds); const sourceSql = idsSql(plan.sources.map(s => s.id));
      const addAsset = db.prepare('INSERT INTO archive_purge_assets(job_id,kind,locator) VALUES(?,?,?)');
      for (const asset of plan.assets) addAsset.run(id, asset.kind, asset.locator);
      const suppress = db.prepare('INSERT OR IGNORE INTO archive_purge_suppression(account_id,kind,identity,job_id) VALUES(?,?,?,?)');
      const suppressMessage = (identity: string) => {
        // Historical Graph aliases can point to an independently retained canonical copy.
        if (!db.prepare(`SELECT 1 FROM emails WHERE account_id=? AND provider_message_id=? AND id NOT IN (${emailSql})`).get(accountId, identity)) {
          suppress.run(accountId, 'message', identity, id);
        }
      };
      for (const email of plan.emails) suppressMessage(email.provider_message_id);
      for (const alias of plan.aliases) if (alias.resource_type === 'message') {
        suppressMessage(alias.source_id); suppressMessage(alias.immutable_id);
      }
      for (const source of plan.sources) {
        suppress.run(accountId, 'source', sourceIdentityKey({ accountId, folderId: source.folder_id, epoch: source.epoch, remoteId: source.remote_id }), id);
        if (plan.backend !== 'imap') suppressMessage(source.remote_id);
      }
      // Fence already fetched pages; new workers see the committed suppression records.
      db.prepare('UPDATE sync_schedule SET epoch=epoch+1,owner=NULL,expires_at=0 WHERE account_id=?').run(accountId);
      db.prepare('DELETE FROM sync_waiters WHERE account_id=?').run(accountId);
      db.prepare('DELETE FROM sync_idle_leases WHERE account_id=?').run(accountId);
      const retiredFailures = db.prepare(`DELETE FROM sync_quarantine WHERE account_id=? AND (
        EXISTS (SELECT 1 FROM archive_sources s WHERE s.id IN (${sourceSql}) AND s.account_id=sync_quarantine.account_id
          AND s.folder_id=sync_quarantine.folder_id AND s.epoch=sync_quarantine.epoch AND s.remote_id=sync_quarantine.remote_id)
        OR EXISTS (SELECT 1 FROM message_sources m WHERE m.email_id IN (${emailSql}) AND m.account_id=sync_quarantine.account_id
          AND m.folder_id=sync_quarantine.folder_id AND m.epoch=sync_quarantine.epoch AND m.remote_id=sync_quarantine.remote_id)
        OR remote_id IN (SELECT identity FROM archive_purge_suppression WHERE account_id=? AND kind='message'))`).run(accountId, accountId).changes;
      if (retiredFailures) resetSyncFailure(accountId, true); // Preserve provider throttles and unrelated failure classes.
      db.prepare(`INSERT INTO archive_content_epochs(account_id,revision) VALUES(?,1)
        ON CONFLICT(account_id) DO UPDATE SET revision=revision+1`).run(accountId);
      // A cached thread summary can contain another message from the same account.
      db.prepare('DELETE FROM digest_cache WHERE email_id IN (SELECT id FROM emails WHERE account_id=?)').run(accountId);
      for (const event of plan.recoveries) {
        const evidence = redactRecovery(event.evidence_json, chosen.emailIds);
        db.prepare('UPDATE graph_recovery_events SET evidence_json=?,redacted_hash=?,redacted_by_purge=? WHERE account_id=? AND plan_hash=?')
          .run(evidence, createHash('sha256').update(evidence).digest('hex'), id, accountId, event.plan_hash);
      }
      db.prepare(`DELETE FROM graph_historical_copies WHERE account_id=? AND email_id IN (${emailSql})`).run(accountId);
      db.prepare(`DELETE FROM message_sources WHERE account_id=? AND email_id IN (${emailSql})`).run(accountId);
      db.prepare(`DELETE FROM archive_sources WHERE account_id=? AND id IN (${sourceSql})`).run(accountId);
      db.prepare(`DELETE FROM deletion_log WHERE account_id=? AND email_id IN (${emailSql})`).run(accountId);
      db.prepare(`DELETE FROM emails WHERE account_id=? AND id IN (${emailSql})`).run(accountId);
      db.prepare("UPDATE archive_purge_jobs SET state='purging',executor_grant=?,started_at=? WHERE id=?").run(executor, Date.now(), id);
      authorize(accountId); return readArchivePurge(accountId, id);
    }).immediate();
  }, { purgeRecovery: true });
}
function removeCache(path: string): void {
  if (!managedCache(path)) fail('PURGE_UNMANAGED_PATH');
  assertPrivateStatePath(cacheRoot, true); assertPrivateStatePath(path);
  try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (existsSync(cacheRoot)) {
    const fd = openSync(cacheRoot, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
}
/** Bounded cleanup. Each unlink can safely repeat after a crash before its receipt commits. */
export async function resumeArchivePurge(accountId: number, id: string, limit = 100) {
  authorize(accountId); if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new RangeError('Invalid purge cleanup limit');
  return withAnalyticsArchive(async () => {
    durableDatabase();
    const row = job(accountId, id); if (row.state === 'preview') fail('PURGE_NOT_CONFIRMED');
    if (row.state === 'complete') return readArchivePurge(accountId, id);
    const { emailIds } = JSON.parse(row.selection_json) as Selection; const emailSql = idsSql(emailIds);
    authorize(accountId);
    await runDuckDB(`DELETE FROM attachments_analytics WHERE account_id=? AND email_id IN (${emailSql})`, [accountId]);
    authorize(accountId);
    await runDuckDB(`DELETE FROM emails_analytics WHERE account_id=? AND id IN (${emailSql})`, [accountId]);
    const db = getDatabase();
    const assets = db.prepare("SELECT kind,locator FROM archive_purge_assets WHERE job_id=? AND state='pending' ORDER BY kind,locator LIMIT ?").all(id, limit) as Asset[];
    for (const asset of assets) db.transaction(() => {
      authorize(accountId);
      const shared = asset.kind === 'blob'
        ? db.prepare('SELECT 1 FROM archive_sources WHERE sha256=? UNION ALL SELECT 1 FROM archive_parts WHERE sha256=? LIMIT 1').get(asset.locator, asset.locator)
        : db.prepare('SELECT 1 FROM attachments WHERE local_path=? LIMIT 1').get(asset.locator);
      if (!shared) { if (asset.kind === 'blob') removeBlobObject(asset.locator); else removeCache(asset.locator); }
      db.prepare('UPDATE archive_purge_assets SET state=? WHERE job_id=? AND kind=? AND locator=?')
        .run(shared ? 'shared' : 'deleted', id, asset.kind, asset.locator);
    }).immediate();
    db.transaction(() => {
      authorize(accountId);
      if (!db.prepare("SELECT 1 FROM archive_purge_assets WHERE job_id=? AND state='pending'").get(id)) {
        db.prepare("UPDATE archive_purge_jobs SET state='complete',completed_at=? WHERE id=? AND state='purging'").run(Date.now(), id);
      }
    }).immediate();
    return readArchivePurge(accountId, id);
  }, { purgeRecovery: true });
}
