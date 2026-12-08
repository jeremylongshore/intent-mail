import { getDatabase } from '../storage/database.js';
import type { ScheduledLease, SyncFailure } from './failure-policy.js';

export type TurnKind = 'sync' | 'local' | 'provider-maintenance';
export type TurnOutcome = 'running' | 'complete' | 'partial' | 'finished' | 'failed' | 'cancelled';

/** Internal lease bookkeeping only. No error text, provider identifiers or content. */
export function startTurnHealth(lease: ScheduledLease, kind: TurnKind): void {
  getDatabase().prepare(`INSERT INTO sync_turn_health(account_id,kind,epoch,started_at,outcome)
    SELECT account_id,?,epoch,?,'running' FROM sync_schedule
    WHERE account_id=? AND owner=? AND epoch=? AND expires_at>?
    ON CONFLICT(account_id,kind) DO UPDATE SET epoch=excluded.epoch,started_at=excluded.started_at,
      finished_at=NULL,outcome='running',failure_code=NULL`)
    .run(kind, Date.now(), lease.accountId, lease.owner, lease.epoch, Date.now());
}

/** A superseded worker can neither finish its successor nor mark a newer attempt healthy. */
export function finishTurnHealth(lease: ScheduledLease, kind: TurnKind, outcome: TurnOutcome, failure?: SyncFailure | null): void {
  getDatabase().prepare(`UPDATE sync_turn_health SET finished_at=MAX(started_at,?),outcome=?,failure_code=?
    WHERE account_id=? AND kind=? AND epoch=? AND EXISTS
      (SELECT 1 FROM sync_schedule WHERE account_id=? AND owner=? AND epoch=?)`)
    .run(Date.now(), outcome, failure?.code ?? null, lease.accountId, kind, lease.epoch, lease.accountId, lease.owner, lease.epoch);
}
