import { initDatabase, closeDatabase } from '../../storage/database.js';
import { runMigrations } from '../../storage/migrations.js';
import { withAccessToken, withAccount, requireAccess } from '../../security/access.js';
import { readAccessTokenFile } from '../../security/credential-file.js';
import { listSourceArchives, readOriginalChunk } from '../../storage/services/source-archive.js';

export async function originals(accountId: number, options: { afterId?: number; emailId?: number; limit?: number; offset?: number }, sourceId?: number): Promise<void> {
  if (!Number.isSafeInteger(accountId) || accountId < 1 || sourceId !== undefined && (!Number.isSafeInteger(sourceId) || sourceId < 1)) throw new Error('Positive account and source IDs are required');
  const token = readAccessTokenFile(); await initDatabase();
  try {
    runMigrations();
    await withAccessToken(token, () => withAccount(accountId, async () => {
      requireAccess('read'); console.log(JSON.stringify(sourceId === undefined ? listSourceArchives(accountId, options) : readOriginalChunk(accountId, sourceId, options)));
    }));
  } finally { closeDatabase(); }
}
