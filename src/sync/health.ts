import { statfsSync } from 'node:fs';
import { z } from 'zod';
import { DB_PATH } from '../config.js';
import { getDatabase } from '../storage/database.js';
import { readArchiveRetention } from '../storage/services/archive-retention.js';
import { guardAccount, guardStorageCapability } from '../security/storage-scope.js';
import { FolderCursorSchema } from '../types/sync-state.js';
import { ImapJobSchema } from '../storage/services/imap-state.js';
import { GraphJobSchema } from '../storage/services/graph-state.js';
import { diagnosticError } from '../security/diagnostics.js';

const HOUR = 3_600_000;
const MAX_STATE_BYTES = 8 * 1024 * 1024;
const failureCodes = new Set(['THROTTLED', 'TRANSIENT', 'AUTH_REQUIRED', 'SECRET_UNAVAILABLE', 'CONFIGURATION', 'CONTENT_BLOCKED', 'FAILED']);
const outcomes = new Set(['running', 'complete', 'partial', 'finished', 'failed', 'cancelled']);
const actions = {
  ARCHIVE_PURGE_PENDING: 'Run archive purge-list for this account and resume its interrupted purge jobs with a purge credential.',
  COLLECTION_DISCONNECTED: 'Local mail is retained. Renew credentials and explicitly resume collection when ready.',
  SYNC_NEVER_COMPLETED: 'Run the collector until its selected scope completes.',
  SYNC_STALE: 'Inspect collector scheduling and its most recent failure.',
  SYNC_INTERRUPTED: 'Run sync again to resume the saved checkpoint.',
  SYNC_FAILED: 'Inspect sync schedule and repair the reported failure before retrying.',
  COVERAGE_PARTIAL: 'Continue collection; saved progress is not complete coverage.',
  COVERAGE_UNKNOWN: 'Run a native collector to establish coverage evidence.',
  COVERAGE_INVALID: 'Inspect saved sync state; this report does not repair it.',
  FOLDER_FAILED: 'Inspect folder permissions and configured selection, then retry sync.',
  ITEMS_BLOCKED: 'Inspect sync failures and explicitly retry repaired items.',
  AUTH_REQUIRED: 'Renew account consent with auth connect.',
  TOKEN_REFRESH_DUE: 'The next collector must refresh its OAuth token; expiry alone does not prove failed consent.',
  CREDENTIALS_MISSING: 'Configure account credentials before running the collector.',
  DISK_FULL: 'Free archive filesystem space or inodes before continuing writes.',
  DISK_LOW: 'Provision archive filesystem capacity.',
  DISK_UNAVAILABLE: 'Inspect archive filesystem availability.',
  BACKUP_UNVERIFIED: 'Create an encrypted backup with retained verification evidence.',
  BACKUP_FAILED: 'Inspect the backup executor and retry the failed backup.',
  BACKUP_STALE: 'Create a fresh backup and retain its evidence.',
  RESTORE_UNVERIFIED: 'Perform a clean-host restore drill and retain its evidence.',
  RESTORE_FAILED: 'Inspect the failed restore drill and repeat it after repair.',
  RESTORE_STALE: 'Repeat the clean-host restore drill.',
} as const;
type HealthCode = keyof typeof actions;
export interface DiskSample { availableBytes: number; totalBytes: number; availableInodes: number | null }
export function sampleArchiveDisk(): DiskSample {
  const fs = statfsSync(DB_PATH);
  return { availableBytes: fs.bavail * fs.bsize, totalBytes: fs.blocks * fs.bsize,
    availableInodes: fs.files > 0 ? fs.ffree : null };
}
interface HealthOptions {
  now?: number; staleAfterMs?: number; backupMaxAgeMs?: number; restoreMaxAgeMs?: number;
  sampleDisk?: () => DiskSample;
}
function timestamp(value: string | null): number | null {
  if (!value) return null;
  const parsed = Date.parse(value.includes('T') ? value : value.replace(' ', 'T') + 'Z');
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}
function parseState<T>(value: string, schema: z.ZodType<T>): T {
  if (Buffer.byteLength(value) > MAX_STATE_BYTES) throw new Error('State limit');
  return schema.parse(JSON.parse(value));
}
interface Coverage {
  state: 'complete' | 'partial' | 'unknown' | 'invalid'; phase: string;
  scope: 'selected-folders' | 'mailbox-including-spam-trash' | 'mailbox-excluding-spam-trash' | 'unknown';
  folders: { known: number; selected: number; complete: number; failed: number; excluded: number; missing: number };
  progress: { unit: 'folders' | 'mailbox'; completed: number; total: number | null };
  pendingMessages: number;
}
/** No folder names, provider IDs or raw job errors cross this boundary. */
function coverage(accountId: number, backend: string): Coverage {
  const db = getDatabase();
  const counts = db.prepare(`SELECT COUNT(*) known,COALESCE(SUM(selected),0) selected,
    COALESCE(SUM(1-selected),0) excluded FROM mail_folders WHERE account_id=?`).get(accountId) as { known: number; selected: number; excluded: number };
  const result: Coverage = { state: 'unknown', phase: 'unknown', scope: 'unknown',
    folders: { ...counts, complete: 0, failed: 0, missing: 0 },
    progress: { unit: 'folders', completed: 0, total: null }, pendingMessages: 0 };
  try {
    if (backend === 'gmail-api') {
      result.progress.unit = 'mailbox';
      const row = db.prepare(`SELECT substr(cursor_json,1,?) cursor_json FROM sync_cursors WHERE account_id=? AND folder_id='gmail:mailbox'`).get(MAX_STATE_BYTES + 1, accountId) as { cursor_json: string } | undefined;
      if (!row) return result;
      const cursor = parseState(row.cursor_json, FolderCursorSchema);
      if (cursor.kind !== 'gmail') throw new Error('Cursor kind');
      result.phase = cursor.phase ?? 'legacy';
      result.scope = cursor.includeSpamTrash === true ? 'mailbox-including-spam-trash'
        : cursor.includeSpamTrash === false ? 'mailbox-excluding-spam-trash' : 'unknown';
      result.pendingMessages = cursor.pending?.ids.length ?? 0;
      const complete = cursor.archiveVersion === 1 && cursor.phase === 'ready' && !cursor.pending && !cursor.pageToken && result.scope !== 'unknown';
      result.state = complete ? 'complete' : 'partial';
      result.progress = { unit: 'mailbox', completed: complete ? 1 : 0, total: 1 };
      // Gmail label views share a single mailbox cursor; they are not independent scans.
      result.folders.complete = complete ? counts.selected : 0;
      return result;
    }
    result.scope = 'selected-folders';
    const table = backend === 'imap' ? 'imap_sync_jobs' : 'graph_sync_jobs';
    const row = db.prepare(`SELECT substr(state_json,1,?) state_json FROM ${table} WHERE account_id=?`).get(MAX_STATE_BYTES + 1, accountId) as { state_json: string } | undefined;
    if (!row) return result;
    const job = backend === 'imap' ? parseState(row.state_json, ImapJobSchema) : parseState(row.state_json, GraphJobSchema);
    if (job.index > job.folders.length || new Set(job.folders).size !== job.folders.length) throw new Error('Job progress');
    result.phase = job.phase;
    result.progress = { unit: 'folders', completed: job.index, total: job.phase === 'discover' || job.phase === 'migrate' ? null : job.folders.length };
    let validComplete = job.phase === 'ready' && job.index === job.folders.length;
    if (backend === 'imap') {
      const rows = db.prepare(`SELECT i.status,COUNT(*) count FROM imap_folder_inventory i
        JOIN mail_folders f USING(account_id,folder_id) WHERE i.account_id=? AND i.generation=?
        AND (f.selected=1 OR i.status IN ('excluded','missing')) GROUP BY i.status`).all(accountId, job.cycle) as Array<{ status: string; count: number }>;
      for (const r of rows) if (r.status === 'complete' || r.status === 'failed' || r.status === 'missing') result.folders[r.status] = r.count;
      result.folders.missing = (db.prepare("SELECT COUNT(*) count FROM imap_folder_inventory WHERE account_id=? AND status='missing'").get(accountId) as { count: number }).count;
      validComplete &&= 'failed' in job && job.failed === 0 && result.folders.failed === 0 && result.folders.complete === job.folders.length;
      // Selected folders with no current inventory are not proven covered.
      const uncovered = db.prepare(`SELECT COUNT(*) count FROM mail_folders f LEFT JOIN imap_folder_inventory i USING(account_id,folder_id)
        WHERE f.account_id=? AND f.selected=1 AND (i.generation IS NULL OR (i.status<>'missing' AND (i.generation<>? OR i.status NOT IN ('complete','excluded'))))`).get(accountId, job.cycle) as { count: number };
      validComplete &&= uncovered.count === 0;
    } else {
      const inventory = db.prepare(`SELECT COALESCE(SUM(present=0),0) missing FROM graph_folder_inventory WHERE account_id=?`).get(accountId) as { missing: number };
      result.folders.missing = inventory.missing;
      validComplete &&= 'archiveVersion' in job && job.archiveVersion === 1;
      let bytes = 0;
      const missing = db.prepare(`SELECT COUNT(*) count FROM mail_folders f LEFT JOIN graph_folder_inventory i USING(account_id,folder_id)
        WHERE f.account_id=? AND f.selected=1 AND (i.generation IS NULL OR (i.present=1 AND i.generation<>?))`).get(accountId, job.cycle) as { count: number };
      validComplete &&= missing.count === 0;
      const current = new Set<string>();
      for (const raw of db.prepare('SELECT folder_id FROM graph_folder_inventory WHERE account_id=? AND generation=?').iterate(accountId, job.cycle)) {
        current.add((raw as { folder_id: string }).folder_id);
        if (current.size > 100000) throw new Error('Inventory limit');
      }
      validComplete &&= job.folders.every(id => current.has(id));
      const rows = db.prepare(`SELECT substr(c.cursor_json,1,?) cursor_json FROM mail_folders f JOIN graph_folder_inventory i USING(account_id,folder_id)
        LEFT JOIN sync_cursors c USING(account_id,folder_id) WHERE f.account_id=? AND f.selected=1 AND i.present=1`).iterate(MAX_STATE_BYTES + 1, accountId);
      for (const raw of rows) {
        const r = raw as { cursor_json: string | null };
        bytes += Buffer.byteLength(r.cursor_json ?? '');
        if (bytes > MAX_STATE_BYTES) throw new Error('State limit');
        if (!r.cursor_json) { validComplete = false; continue; }
        const cursor = parseState(r.cursor_json, FolderCursorSchema);
        if (cursor.kind !== 'graph') throw new Error('Cursor kind');
        result.pendingMessages += cursor.pending?.ids.length ?? 0;
        const complete = cursor.phase === 'delta' && cursor.identity === 'immutable' && cursor.cycle === job.cycle && !cursor.pending && !cursor.reconcile;
        if (complete) result.folders.complete++; else validComplete = false;
      }
    }
    result.state = validComplete ? 'complete' : 'partial';
  } catch {
    result.state = 'invalid'; result.phase = 'unavailable'; result.pendingMessages = 0;
    result.progress = { unit: result.progress.unit, completed: 0, total: null };
  }
  return result;
}

/** Read-only, account-scoped snapshot. It does not decrypt credentials, contact providers or migrate/repair state. */
export function accountHealth(accountId: number, options: HealthOptions = {}) {
  if (!Number.isSafeInteger(accountId) || accountId < 1) throw new Error('Invalid account');
  guardAccount(accountId); guardStorageCapability('read');
  const now = options.now ?? Date.now();
  const thresholds = { staleAfterMs: options.staleAfterMs ?? HOUR, backupMaxAgeMs: options.backupMaxAgeMs ?? 24 * HOUR,
    restoreMaxAgeMs: options.restoreMaxAgeMs ?? 30 * 24 * HOUR };
  if (![now, ...Object.values(thresholds)].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('Invalid health thresholds');
  const db = getDatabase();
  return db.transaction(() => {
    const schema = db.prepare("SELECT COUNT(*) count FROM sqlite_schema WHERE type='table' AND name IN ('sync_turn_health','recovery_health','archive_retention','archive_purge_jobs')").get() as { count: number };
    if (schema.count !== 4) throw diagnosticError('HEALTH_SCHEMA_REQUIRED');
    const account = db.prepare(`SELECT backend,is_active,last_sync_at,token_expires_at,
      access_token IS NOT NULL has_access,refresh_token IS NOT NULL has_refresh FROM accounts WHERE id=?`).get(accountId) as {
      backend: string; is_active: number; last_sync_at: string | null; token_expires_at: string | null; has_access: number; has_refresh: number;
    } | undefined;
    if (!account?.is_active) throw new Error('Account unavailable');
    const codes = new Set<HealthCode>();
    const retention = readArchiveRetention(accountId);
    const pendingPurges = (db.prepare("SELECT COUNT(*) count FROM archive_purge_jobs WHERE account_id=? AND state='purging'").get(accountId) as { count: number }).count;
    if (pendingPurges) codes.add('ARCHIVE_PURGE_PENDING');
    if (retention.disconnectedAt !== null) codes.add('COLLECTION_DISCONNECTED');
    const schedule = db.prepare('SELECT epoch,owner IS NOT NULL owned,expires_at,next_attempt_at,failure_code FROM sync_schedule WHERE account_id=?').get(accountId) as {
      epoch: number; owned: number; expires_at: number; next_attempt_at: number; failure_code: string | null;
    } | undefined;
    const turn = db.prepare("SELECT epoch,started_at,finished_at,outcome,failure_code FROM sync_turn_health WHERE account_id=? AND kind='sync'").get(accountId) as {
      epoch: number; started_at: number; finished_at: number | null; outcome: string; failure_code: string | null;
    } | undefined;
    const active = !!schedule?.owned && schedule.expires_at > now;
    const lastAttempt = turn ? { startedAt: turn.started_at, finishedAt: turn.finished_at,
      outcome: turn.outcome === 'running' && (!active || schedule?.epoch !== turn.epoch) ? 'interrupted' : outcomes.has(turn.outcome) ? turn.outcome : 'unknown',
      failureCode: turn.failure_code && failureCodes.has(turn.failure_code) ? turn.failure_code : null } : null;
    if (lastAttempt?.outcome === 'interrupted') codes.add('SYNC_INTERRUPTED');
    const lastSuccessAt = timestamp(account.last_sync_at);
    const lagMs = lastSuccessAt === null ? null : Math.max(0, now - lastSuccessAt);
    if (lastSuccessAt === null) codes.add('SYNC_NEVER_COMPLETED');
    else if (lagMs! > thresholds.staleAfterMs || lastSuccessAt > now) codes.add('SYNC_STALE');
    const failureCode = schedule?.failure_code && failureCodes.has(schedule.failure_code) ? schedule.failure_code : null;
    if (failureCode || lastAttempt?.outcome === 'failed') codes.add('SYNC_FAILED');
    const expiresAt = timestamp(account.token_expires_at);
    const auth = retention.disconnectedAt !== null ? 'disconnected' : failureCode === 'AUTH_REQUIRED' ? 'reauthorization-required' : account.backend === 'imap' ? 'not-probed'
      : !account.has_access && !account.has_refresh ? 'missing' : expiresAt !== null && expiresAt <= now ? 'refresh-due' : 'not-probed';
    if (auth === 'reauthorization-required') codes.add('AUTH_REQUIRED');
    if (auth === 'refresh-due') codes.add('TOKEN_REFRESH_DUE');
    if (auth === 'missing') codes.add('CREDENTIALS_MISSING');
    const covered = coverage(accountId, account.backend);
    const quarantined = db.prepare(`SELECT COALESCE(SUM(status='blocked'),0) blocked,COALESCE(SUM(status='retry'),0) retry
      FROM sync_quarantine WHERE account_id=?`).get(accountId) as { blocked: number; retry: number };
    if (quarantined.blocked + quarantined.retry > 0) { codes.add('ITEMS_BLOCKED'); if (covered.state === 'complete') covered.state = 'partial'; }
    if (covered.folders.failed > 0) codes.add('FOLDER_FAILED');
    if (covered.state !== 'complete') codes.add(covered.state === 'partial' ? 'COVERAGE_PARTIAL' : covered.state === 'invalid' ? 'COVERAGE_INVALID' : 'COVERAGE_UNKNOWN');
    const queued = db.prepare('SELECT COUNT(*) count FROM sync_waiters WHERE account_id=? AND expires_at>?').get(accountId, now) as { count: number };
    let disk: { state: 'ok' | 'low' | 'full' | 'unavailable'; availableBytes: number | null; totalBytes: number | null; availableInodes: number | null };
    try {
      const sample = (options.sampleDisk ?? sampleArchiveDisk)();
      if (![sample.availableBytes, sample.totalBytes].every(n => Number.isSafeInteger(n) && n >= 0) || sample.totalBytes === 0 || sample.availableBytes > sample.totalBytes ||
        sample.availableInodes !== null && (!Number.isSafeInteger(sample.availableInodes) || sample.availableInodes < 0)) throw new Error('Disk sample');
      const state = sample.availableBytes === 0 || sample.availableInodes === 0 ? 'full'
        : sample.availableBytes < 256 * 1024 * 1024 || sample.availableBytes / sample.totalBytes < 0.05 ? 'low' : 'ok';
      disk = { ...sample, state };
      if (state !== 'ok') codes.add(state === 'full' ? 'DISK_FULL' : 'DISK_LOW');
    } catch { disk = { state: 'unavailable', availableBytes: null, totalBytes: null, availableInodes: null }; codes.add('DISK_UNAVAILABLE'); }
    const recovery = (kind: 'backup' | 'restore') => {
      const row = db.prepare('SELECT observed_at,outcome,last_success_at,evidence_sha256 IS NOT NULL has_evidence FROM recovery_health WHERE account_id=? AND kind=?').get(accountId, kind) as {
        observed_at: number; outcome: string; last_success_at: number | null; has_evidence: number;
      } | undefined;
      const ageMs = row?.last_success_at ? Math.max(0, now - row.last_success_at) : null;
      const maxAge = kind === 'backup' ? thresholds.backupMaxAgeMs : thresholds.restoreMaxAgeMs;
      const state = row?.outcome === 'failed' ? 'failed' : !row?.has_evidence || ageMs === null || row.observed_at > now ? 'unverified' : ageMs > maxAge ? 'stale' : 'reported-success';
      // A database receipt is an executor report, not an independent verification by this read.
      codes.add(kind === 'backup' ? state === 'failed' ? 'BACKUP_FAILED' : state === 'stale' ? 'BACKUP_STALE' : 'BACKUP_UNVERIFIED'
        : state === 'failed' ? 'RESTORE_FAILED' : state === 'stale' ? 'RESTORE_STALE' : 'RESTORE_UNVERIFIED');
      return { state, observedAt: row?.observed_at ?? null, lastReportedSuccessAt: row?.last_success_at ?? null, ageMs, independentlyVerified: false as const };
    };
    const backup = recovery('backup'); const restore = recovery('restore');
    return { schemaVersion: 1, accountId, backend: account.backend, observedAt: now,
      status: codes.size ? 'attention-required' : 'healthy', thresholds,
      sync: { lastAttempt, lastDurableSuccessAt: lastSuccessAt, lagMs, failureCode, active,
        nextAttemptAt: schedule?.next_attempt_at || null }, coverage: covered,
      queue: { waitingTurns: queued.count, pendingMessages: covered.pendingMessages, retryItems: quarantined.retry, blockedItems: quarantined.blocked },
      auth: { state: auth, tokenExpiresAt: expiresAt }, retention, purge: { pendingJobs: pendingPurges }, disk, backup, restore,
      diagnostics: [...codes].map(code => ({ code, action: actions[code] })) };
  }).deferred();
}
