import { initDatabase, closeDatabase } from '../../storage/database.js';
import { runMigrations } from '../../storage/migrations.js';
import { withAccessToken, withAccount, requireAccess } from '../../security/access.js';
import { readAccessTokenFile } from '../../security/credential-file.js';
import { getSyncSchedule, resumeAccountSync } from '../../sync/schedule.js';

export async function syncSchedule(accountId: number, resume = false): Promise<void> {
  if (!Number.isSafeInteger(accountId) || accountId < 1) throw new Error('A positive account ID is required');
  const token = readAccessTokenFile();
  await initDatabase();
  try {
    runMigrations();
    await withAccessToken(token, () => withAccount(accountId, async () => {
      requireAccess('read', ...(resume ? ['sync'] as const : []));
      console.log(JSON.stringify(resume ? resumeAccountSync(accountId) : getSyncSchedule(accountId)));
    }));
  } finally { closeDatabase(); }
}
