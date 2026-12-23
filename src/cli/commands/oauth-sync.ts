import { createGmailSync } from '../../connectors/gmail/sync.js';
import { createOutlookSync } from '../../connectors/outlook/sync.js';
import { getProviderClientForAccount } from '../../connectors/provider-client.js';
import { requireAccess, withAccessToken, withAccount } from '../../security/access.js';
import { readAccessTokenFile } from '../../security/credential-file.js';
import { closeDatabase, initDatabase } from '../../storage/database.js';
import { runMigrations } from '../../storage/migrations.js';
import { getAccountById } from '../../storage/services/account-storage.js';
import { AccountBackend } from '../../types/account.js';

/** Perform one bounded turn. Only aggregate progress is printed in the service journal. */
export async function collectOAuthAccount(accountId: number): Promise<void> {
  if (!Number.isSafeInteger(accountId) || accountId < 1) throw new Error('A positive account ID is required');
  const token = readAccessTokenFile();
  await initDatabase();
  try {
    runMigrations();
    await withAccessToken(token, () => withAccount(accountId, async () => {
      requireAccess('read', 'sync');
      const account = getAccountById(accountId);
      if (!account?.isActive) throw new Error('Active OAuth account required');
      const client = () => getProviderClientForAccount(accountId, 'read');
      let collector;
      switch (account.backend) {
        case AccountBackend.GMAIL_API:
          collector = createGmailSync(async () => (await client()).gmail!, accountId);
          break;
        case AccountBackend.MICROSOFT_GRAPH:
          collector = createOutlookSync(async () => (await client()).outlook!, accountId);
          break;
        default:
          throw new Error('OAuth collector requires Gmail or Microsoft Graph');
      }
      const { messagesAdded, messagesDeleted, caughtUp } = await collector.run();
      console.log(JSON.stringify({ accountId, messagesAdded, messagesDeleted, caughtUp }));
    }));
  } finally { closeDatabase(); }
}
