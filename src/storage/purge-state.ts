import { createHash } from 'node:crypto';
import { getDatabase } from './database.js';
import type { SourceIdentity } from './services/source-archive.js';

export const sourceIdentityKey = (item: SourceIdentity): string => JSON.stringify([item.folderId, item.epoch, item.remoteId]);
export class SourcePurgedError extends Error {
  readonly code = 'ARCHIVE_SOURCE_PURGED';
  constructor() { super('This source was explicitly purged from the local archive'); }
}
/** Internal collector policy; callers must already hold account/lease authority. */
export function isSourcePurged(item: SourceIdentity): boolean {
  const db = getDatabase();
  const account = db.prepare('SELECT backend FROM accounts WHERE id=?').get(item.accountId) as { backend: string } | undefined;
  const providerId = account?.backend === 'imap'
    ? 'imap:' + createHash('sha256').update(JSON.stringify([item.folderId, item.epoch, Number(item.remoteId)])).digest('hex')
    : item.remoteId;
  return !!db.prepare(`SELECT 1 FROM archive_purge_suppression WHERE account_id=? AND
    ((kind='source' AND identity=?) OR (kind='message' AND identity=?))`).get(item.accountId, sourceIdentityKey(item), providerId);
}
export function assertSourceNotPurged(item: SourceIdentity): void {
  if (isSourcePurged(item)) throw new SourcePurgedError();
}
export function archiveContentEpoch(accountId: number): number {
  return (getDatabase().prepare('SELECT revision FROM archive_content_epochs WHERE account_id=?').get(accountId) as { revision: number } | undefined)?.revision ?? 0;
}
