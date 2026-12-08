import { getDatabase } from '../storage/database.js';
import { AccessDeniedError } from '../security/access.js';
import { guardAccount, guardStorageCapability } from '../security/storage-scope.js';
import { assertSyncLease } from './account-lease.js';
import { credentialRevision, resetSyncFailure, type SyncFailure } from './failure-policy.js';

function authorize(accountId: number): void {
  guardAccount(accountId); guardStorageCapability('read');
  if (!Number.isSafeInteger(accountId) || accountId < 1 || !getDatabase().prepare('SELECT 1 FROM accounts WHERE id=? AND is_active=1').get(accountId)) throw new AccessDeniedError();
}

/** Public diagnostics contain fixed failure codes, never credential revisions or exception text. */
export function getSyncSchedule(accountId: number) {
  authorize(accountId);
  const row = getDatabase().prepare(`SELECT owner,expires_at,next_attempt_at,failure_count,failure_code,
    provider_retry_after_at,blocked_revision FROM sync_schedule WHERE account_id=?`).get(accountId) as {
      owner: string | null; expires_at: number; next_attempt_at: number; failure_count: number;
      failure_code: SyncFailure['code'] | null; provider_retry_after_at: number; blocked_revision: string | null;
    } | undefined;
  const now = Date.now();
  const recovered = row?.blocked_revision != null && row.blocked_revision !== credentialRevision(accountId);
  const next = recovered ? row!.provider_retry_after_at : row?.next_attempt_at ?? 0;
  const blocked = row?.blocked_revision != null && !recovered;
  const running = !!row?.owner && row.expires_at > now;
  return { accountId, status: running ? 'running' : blocked ? 'blocked' : next > now ? 'deferred' : 'ready',
    failureCount: recovered ? 0 : row?.failure_count ?? 0, failureCode: recovered ? null : row?.failure_code ?? null,
    nextAttemptAt: blocked ? null : next, providerRetryAt: row?.provider_retry_after_at ?? 0 };
}

/** Explicit retry after an external secret repair. Provider deadlines and message quarantine remain intact. */
export function resumeAccountSync(accountId: number) {
  authorize(accountId); guardStorageCapability('sync');
  const db = getDatabase();
  return db.transaction(() => {
    authorize(accountId); guardStorageCapability('sync'); assertSyncLease(accountId);
    db.prepare('INSERT OR IGNORE INTO sync_schedule(account_id) VALUES(?)').run(accountId);
    resetSyncFailure(accountId);
    return getSyncSchedule(accountId);
  }).immediate();
}
