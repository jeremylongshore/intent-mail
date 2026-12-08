import { readFileSync } from 'node:fs';
import { createAccount, getAccountByEmail } from '../../storage/services/account-storage.js';
import { EmailProvider } from '../../types/account.js';
import { initDatabase, closeDatabase, getDatabase } from '../../storage/database.js';
import { runMigrations } from '../../storage/migrations.js';
import { saveImapProfile } from '../../storage/services/imap-profile.js';
import { validateImapConfig } from '../../connectors/imap-config.js';
import { syncImapAccount } from '../../connectors/imap-sync.js';
import { startImapCollector } from '../../sync/imap-collector.js';
import { assertPrivateStatePath } from '../../storage/private-state.js';
import { withAccessToken, withAccount, requireAccess } from '../../security/access.js';
import { readAccessTokenFile } from '../../security/credential-file.js';

export async function registerImapAccount(path: string): Promise<number> {
  await initDatabase(); runMigrations();
  try {
    const input = JSON.parse(readFileSync(assertPrivateStatePath(path), 'utf8')) as { connection: unknown; sync?: unknown };
    const connection = validateImapConfig(input.connection);
    return getDatabase().transaction(() => {
      const account = getAccountByEmail(connection.user) ?? createAccount({ provider: EmailProvider.IMAP, email: connection.user });
      saveImapProfile(account.id, connection, input.sync ?? {});
      return account.id;
    })();
  } catch { throw new Error('IMAP registration failed; check the private profile file and account identity'); }
  finally { closeDatabase(); }
}

export async function runImapSync(accountId: number, watch = false): Promise<void> {
  if (!Number.isSafeInteger(accountId) || accountId < 1) throw new Error('A positive account ID is required');
  const token = readAccessTokenFile();
  await initDatabase(); runMigrations();
  try {
    await withAccessToken(token, () => withAccount(accountId, async () => {
      requireAccess('read', 'sync');
      if (!watch) {
        const result = await syncImapAccount(accountId);
        requireAccess('read', 'sync');
        console.log(JSON.stringify(result));
        if (result.coverage.some(folder => folder.status === 'failed')) process.exitCode = 1;
        return;
      }
      const collector = startImapCollector(accountId, result => { requireAccess('read', 'sync'); console.log(JSON.stringify(result)); }, code => console.error(code));
      const stop = () => { void collector.stop(); };
      process.once('SIGINT', stop); process.once('SIGTERM', stop);
      try { await collector.done; }
      finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
    }));
  } finally { closeDatabase(); }
}
