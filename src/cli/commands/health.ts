import { initReadonlyDatabase, closeDatabase } from '../../storage/database.js';
import { withAccessToken, withAccount, requireAccess } from '../../security/access.js';
import { readAccessTokenFile } from '../../security/credential-file.js';
import { accountHealth } from '../../sync/health.js';

export async function showHealth(accountId: number): Promise<void> {
  if (!Number.isSafeInteger(accountId) || accountId < 1) throw new Error('A positive account ID is required');
  const token = readAccessTokenFile();
  initReadonlyDatabase();
  try {
    await withAccessToken(token, () => withAccount(accountId, () => {
      requireAccess('read');
      const report = accountHealth(accountId);
      console.log(JSON.stringify(report));
      if (report.status !== 'healthy') process.exitCode = 2;
    }));
  } finally { closeDatabase(); }
}
