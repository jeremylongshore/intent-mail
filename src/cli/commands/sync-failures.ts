import { initDatabase, closeDatabase } from '../../storage/database.js';
import { runMigrations } from '../../storage/migrations.js';
import { withAccessToken, withAccount, requireAccess } from '../../security/access.js';
import { readAccessTokenFile } from '../../security/credential-file.js';
import { listSyncFailures, retrySyncItem } from '../../sync/quarantine.js';

export async function syncFailures(accountId: number, options: { afterId?: number; limit?: number; includeResolved?: boolean }, failureId?: number): Promise<void> {
  if (!Number.isSafeInteger(accountId) || accountId < 1) throw new Error('A positive account ID is required');
  const token = readAccessTokenFile();
  await initDatabase();
  try {
    runMigrations();
    await withAccessToken(token, () => withAccount(accountId, async () => {
      requireAccess('read', ...(failureId === undefined ? [] : ['sync'] as const));
      const result = failureId === undefined ? listSyncFailures(accountId, options) : retrySyncItem(accountId, failureId);
      console.log(JSON.stringify(result));
    }));
  } finally { closeDatabase(); }
}
