import { initDatabase, closeDatabase } from '../../storage/database.js';
import { runMigrations } from '../../storage/migrations.js';
import { withAccessToken, withAccount } from '../../security/access.js';
import { readAccessTokenFile } from '../../security/credential-file.js';
import { readArchiveRetention, disconnectArchiveAccount, resumeArchiveCollection } from '../../storage/services/archive-retention.js';

export async function retention(accountId: number, operation: 'state' | 'disconnect' | 'resume'): Promise<void> {
  if (!Number.isSafeInteger(accountId) || accountId < 1) throw new Error('Positive account ID required');
  const token = readAccessTokenFile(); await initDatabase();
  try {
    runMigrations();
    await withAccessToken(token, () => withAccount(accountId, () => {
      const action = { state: readArchiveRetention, disconnect: disconnectArchiveAccount, resume: resumeArchiveCollection }[operation];
      console.log(JSON.stringify(action(accountId)));
    }));
  } finally { closeDatabase(); }
}
