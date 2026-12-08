import { getDatabase } from '../database.js';
import { guardAccount, guardStorageCapability } from '../../security/storage-scope.js';
import { StorageError } from '../../types/storage.js';

export interface ArchiveRetentionState {
  accountId: number;
  mode: 'retain-until-purge';
  disconnectedAt: number | null;
  localArchiveRetained: true;
}

export function readArchiveRetention(accountId: number): ArchiveRetentionState {
  guardAccount(accountId); guardStorageCapability('read');
  const db = getDatabase();
  if (!db.prepare('SELECT 1 FROM accounts WHERE id=?').get(accountId)) throw new StorageError('Account is unavailable', 'ACCOUNT_NOT_FOUND');
  const row = db.prepare('SELECT disconnected_at FROM archive_retention WHERE account_id=?').get(accountId) as { disconnected_at: number | null } | undefined;
  return { accountId, mode: 'retain-until-purge', disconnectedAt: row?.disconnected_at ?? null, localArchiveRetained: true };
}

/** Local disconnect does not revoke consent at the remote provider or delete any mail. */
export function disconnectArchiveAccount(accountId: number): ArchiveRetentionState {
  guardAccount(accountId); guardStorageCapability('manage-accounts');
  const db = getDatabase();
  return db.transaction(() => {
    const state = readArchiveRetention(accountId);
    const credentials = db.prepare(`SELECT 1 FROM accounts WHERE id=? AND
      (access_token IS NOT NULL OR refresh_token IS NOT NULL OR token_expires_at IS NOT NULL OR push_enabled<>0)`).get(accountId);
    const consent = db.prepare("SELECT 1 FROM account_consent WHERE account_id=? AND status<>'revoked'").get(accountId);
    const exchange = db.prepare("SELECT 1 FROM oauth_sessions WHERE account_id=? AND status IN ('pending','exchanging')").get(accountId);
    if (state.disconnectedAt !== null && !credentials && !consent && !exchange) return state;
    const now = Date.now();
    db.prepare(`INSERT INTO archive_retention(account_id,disconnected_at,updated_at) VALUES(?,?,?)
      ON CONFLICT(account_id) DO UPDATE SET disconnected_at=COALESCE(disconnected_at,excluded.disconnected_at),updated_at=excluded.updated_at`).run(accountId, now, now);
    db.prepare(`UPDATE accounts SET access_token=NULL,refresh_token=NULL,token_expires_at=NULL,
      token_revision=token_revision+1,sync_configuration_revision=sync_configuration_revision+1,
      push_enabled=0,watch_expiration=NULL,watch_history_id=NULL,updated_at=datetime('now') WHERE id=?`).run(accountId);
    db.prepare("UPDATE account_consent SET status='revoked',revision=revision+1,updated_at=? WHERE account_id=?").run(now, accountId);
    db.prepare('DELETE FROM oauth_refresh_leases WHERE account_id=?').run(accountId);
    db.prepare("UPDATE oauth_sessions SET verifier=NULL,status='expired' WHERE account_id=? AND status IN ('pending','exchanging')").run(accountId);
    // Increment the fencing epoch before releasing ownership. Late page commits
    // and credential refreshes cannot resurrect disconnected collection.
    db.prepare('UPDATE sync_schedule SET epoch=epoch+1,owner=NULL,expires_at=0 WHERE account_id=?').run(accountId);
    db.prepare('DELETE FROM sync_waiters WHERE account_id=?').run(accountId);
    db.prepare('DELETE FROM sync_idle_leases WHERE account_id=?').run(accountId);
    return readArchiveRetention(accountId);
  }).immediate();
}

/** Explicit owner action after renewing provider consent/credentials where needed. */
export function resumeArchiveCollection(accountId: number): ArchiveRetentionState {
  guardAccount(accountId); guardStorageCapability('manage-accounts');
  const db = getDatabase();
  return db.transaction(() => {
    const state = readArchiveRetention(accountId);
    if (state.disconnectedAt === null) return state;
    const account = db.prepare('SELECT backend,access_token,refresh_token FROM accounts WHERE id=?').get(accountId) as {
      backend: string; access_token: string | null; refresh_token: string | null;
    };
    if (account.backend === 'imap') {
      if (!db.prepare('SELECT 1 FROM imap_profiles WHERE account_id=?').get(accountId)) throw new StorageError('Configure the IMAP profile before resuming', 'ACCOUNT_RECONNECT_REQUIRED');
    } else if (!account.access_token || !account.refresh_token ||
      !db.prepare("SELECT 1 FROM account_consent WHERE account_id=? AND status='active'").get(accountId)) {
      throw new StorageError('Renew provider consent before resuming', 'ACCOUNT_RECONNECT_REQUIRED');
    }
    db.prepare('UPDATE archive_retention SET disconnected_at=NULL,updated_at=? WHERE account_id=?').run(Date.now(), accountId);
    db.prepare('UPDATE accounts SET sync_configuration_revision=sync_configuration_revision+1 WHERE id=?').run(accountId);
    return readArchiveRetention(accountId);
  }).immediate();
}
