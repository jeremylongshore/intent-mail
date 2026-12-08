import { getDatabase } from '../storage/database.js';
import { AccessDeniedError } from '../security/access.js';
import { DisclosureDeniedError } from '../security/content-policy.js';
import { httpFailureStatus, isGmailThrottle } from '../connectors/shared/provider-failure.js';

export interface SyncFailure {
  code: 'THROTTLED' | 'TRANSIENT' | 'AUTH_REQUIRED' | 'SECRET_UNAVAILABLE' | 'CONFIGURATION' | 'CONTENT_BLOCKED' | 'FAILED';
  blocked?: boolean; retryAt?: number;
}
export function classifySyncFailure(error: unknown): SyncFailure | null {
  if (error instanceof AccessDeniedError || error instanceof DisclosureDeniedError) return null;
  if (!(error instanceof Error)) return { code: 'FAILED' };
  const e = error as Error & { code?: string | number; reason?: string; retryAt?: number };
  if (e.name === 'AbortError' || e.code === 'CANCELLED' || e.code === 'CURSOR_CONFLICT' || e.reason === 'INVALID_LIMIT' || e.code === 'INVALID_LIMIT' ||
      e.code === 'GRAPH_RECOVERY_INVALID' || e.code === 'GRAPH_RECOVERY_STALE') return null;
  if (e.code === 'SYNC_ITEM_QUARANTINED' || e.code === 'GMAIL_SYNC_INCOMPLETE' || e.code === 'GRAPH_SYNC_INCOMPLETE' || ['MESSAGE_TOO_LARGE', 'TRUNCATED_MESSAGE_BODY', 'MESSAGE_IDENTITY_MISMATCH', 'INVALID_MESSAGE_STRUCTURE'].includes(String(e.code ?? ''))) return { code: 'CONTENT_BLOCKED' };
  if (['SYNC_IN_PROGRESS', 'SYNC_CAPACITY', 'SYNC_DEFERRED', 'SYNC_BLOCKED', 'SYNC_LEASE_LOST', 'SYNC_SCOPE_UNAVAILABLE', 'SYNC_QUEUE_TIMEOUT'].includes(String(e.code ?? ''))) return null;
  const retryAt = Number.isSafeInteger(e.retryAt) && e.retryAt! > Date.now() ? e.retryAt : undefined;
  if (retryAt || isGmailThrottle(error)) return { code: 'THROTTLED', retryAt };
  const status = httpFailureStatus(error);
  if (status === 401 || status === 403 || ['OAUTH_REAUTHORIZE_REQUIRED', 'OAUTH_CONSENT_DENIED', 'IMAP_AUTH_REQUIRED'].includes(String(e.code ?? ''))) return { code: 'AUTH_REQUIRED', blocked: true };
  if (e.code === 'SECRET_UNAVAILABLE') return { code: 'SECRET_UNAVAILABLE', blocked: true };
  if (['OAUTH_CONFIGURATION', 'IMAP_CONFIGURATION_INVALID'].includes(String(e.code ?? ''))) return { code: 'CONFIGURATION', blocked: true };
  if (status && status >= 500 || e.name === 'TimeoutError' || e.code === 'IMAP_CONNECTION_FAILED' || e.code === 'OAUTH_REFRESH_BUSY' ||
      ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes(String(e.code ?? ''))) return { code: 'TRANSIENT' };
  return { code: 'FAILED' };
}
export function credentialRevision(accountId: number): string {
  const row = getDatabase().prepare(`SELECT a.token_revision,a.sync_configuration_revision,COALESCE(c.revision,0) consent_revision
    FROM accounts a LEFT JOIN account_consent c ON c.account_id=a.id WHERE a.id=?`).get(accountId) as
    { token_revision: number; sync_configuration_revision: number; consent_revision: number } | undefined;
  return row ? `${row.token_revision}:${row.consent_revision}:${row.sync_configuration_revision}` : 'missing';
}
export interface ScheduledLease { accountId: number; owner: string; epoch: number; credentialRevision?: string }

/** All updates are fenced by the exact owner/epoch, including cleanup after a late failure. */
export function finishSyncLease(lease: ScheduledLease, failure?: SyncFailure | null): void {
  const db = getDatabase();
  db.transaction(() => {
    const row = db.prepare('SELECT failure_count,provider_retry_after_at FROM sync_schedule WHERE account_id=? AND owner=? AND epoch=?')
      .get(lease.accountId, lease.owner, lease.epoch) as { failure_count: number; provider_retry_after_at: number } | undefined;
    if (!row) return;
    // A request-specific denial/cancellation releases ownership without erasing the account's history.
    if (failure === null) {
      db.prepare('UPDATE sync_schedule SET owner=NULL,expires_at=0 WHERE account_id=? AND owner=? AND epoch=?').run(lease.accountId, lease.owner, lease.epoch);
      return;
    }
    const revision = credentialRevision(lease.accountId);
    const recovered = failure?.blocked && lease.credentialRevision !== undefined && lease.credentialRevision !== revision;
    const count = failure && !recovered ? Math.min(30, row.failure_count + 1) : 0;
    const ceiling = Math.min(300000, 1000 * 2 ** count);
    const delay = count ? Math.floor(ceiling / 2 + Math.random() * ceiling / 2) : 0;
    const providerDue = Math.max(row.provider_retry_after_at, failure?.retryAt ?? 0);
    const blocked = failure?.blocked && !recovered ? revision : null;
    const next = blocked ? Number.MAX_SAFE_INTEGER : Math.max(providerDue, count ? Date.now() + delay : 0);
    db.prepare(`UPDATE sync_schedule SET owner=NULL,expires_at=0,resume_requested=0,failure_count=?,failure_code=?,blocked_revision=?,
      provider_retry_after_at=?,next_attempt_at=? WHERE account_id=? AND owner=? AND epoch=?`)
      .run(count, failure && !recovered ? failure.code : null, blocked, providerDue, next, lease.accountId, lease.owner, lease.epoch);
  }).immediate();
}

/** Call only inside an authorized transaction with no competing owner. Throttling is never cleared. */
export function resetSyncFailure(accountId: number, contentOnly = false): void {
  const db = getDatabase();
  if (!db.inTransaction) throw new Error('Schedule reset requires a transaction');
  db.prepare(`UPDATE sync_schedule SET failure_count=0,failure_code=NULL,blocked_revision=NULL,resume_requested=1,next_attempt_at=provider_retry_after_at
    WHERE account_id=? ${contentOnly ? "AND failure_code='CONTENT_BLOCKED' AND blocked_revision IS NULL" : ''}`).run(accountId);
}
