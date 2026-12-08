import { getDatabase, isDatabaseOpen } from '../database.js';
import { guardAccount } from '../../security/storage-scope.js';
import { diagnosticError } from '../../security/diagnostics.js';

/** Runs at the actual network boundary, including retries and byte streams. */
export function guardGraphMessageIdentity(accountId: number, messageId: string): void {
  guardAccount(accountId);
  if (!isDatabaseOpen()) return;
  const db = getDatabase();
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='graph_historical_copies'").get()) return;
  if (db.prepare(`SELECT 1 FROM graph_historical_copies WHERE account_id=? AND source_id=?
    UNION ALL SELECT 1 FROM graph_id_aliases WHERE account_id=? AND resource_type='message' AND source_id=? AND immutable_id<>source_id`)
    .get(accountId, messageId, accountId, messageId)) {
    throw diagnosticError('GRAPH_HISTORICAL_COPY');
  }
}
