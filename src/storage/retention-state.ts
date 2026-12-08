import { getDatabase } from './database.js';

/** Internal dispatch check. Public state reads must also enforce account authority. */
export function isAccountDisconnected(accountId: number): boolean {
  return Boolean(getDatabase().prepare('SELECT 1 FROM archive_retention WHERE account_id=? AND disconnected_at IS NOT NULL').get(accountId));
}
