/** Owner-facing, content-free startup validation and support receipts. */
import { requireIngestionPolicy } from './content-policy.js';
import { getDatabase } from '../storage/database.js';
import { getCurrentVersion } from '../storage/migrations.js';
import { getMasterKey } from '../storage/token-crypto.js';
import { getImapProfile } from '../storage/services/imap-profile.js';
import { resolveSecret } from './secret-source.js';
import { readAccessTokenFile } from './credential-file.js';
import { withAccessToken, withAccount, hasAccessContext } from './access.js';

export async function checkCollectorRuntime(accountId: number): Promise<{ ready: true; accountId: number; uid: number }> {
  if (hasAccessContext()) throw new Error('Runtime maintenance requires the local OS owner');
  const uid = process.getuid?.();
  if (uid === undefined || uid === 0) throw new Error('Collector must run as a dedicated non-root user');
  if (!Number.isSafeInteger(accountId) || accountId < 1) throw new Error('Positive account ID required');
  // Key validation is needed only when OAuth ciphertext is present.
  if (getDatabase().prepare('SELECT 1 FROM accounts WHERE access_token IS NOT NULL OR refresh_token IS NOT NULL LIMIT 1').get()) getMasterKey();
  return withAccessToken(readAccessTokenFile(), () => withAccount(accountId, async () => {
    requireIngestionPolicy(accountId);
    const profile = getImapProfile(accountId);
    if (!profile) throw new Error('Read-only IMAP profile required');
    await resolveSecret(profile.connection.password);
    requireIngestionPolicy(accountId);
    return { ready: true as const, accountId, uid };
  }));
}
/** No environment dump, paths, identities, grant values, provider IDs or error causes. */
export function runtimeDiagnostics() {
  if (hasAccessContext()) throw new Error('Runtime maintenance requires the local OS owner');
  const db = getDatabase();
  const accounts = db.prepare(`SELECT COUNT(*) AS total,
    SUM(CASE WHEN access_token IS NOT NULL OR refresh_token IS NOT NULL THEN 1 ELSE 0 END) AS withOAuth,
    SUM(CASE WHEN (access_token IS NOT NULL AND access_token NOT LIKE 'enc:v1:%') OR
      (refresh_token IS NOT NULL AND refresh_token NOT LIKE 'enc:v1:%') THEN 1 ELSE 0 END) AS withLegacyPlaintext
    FROM accounts`).get();
  return { schemaVersion: 1, databaseSchema: getCurrentVersion(), uid: process.getuid?.(),
    node: process.versions.node, accounts, keySource: process.env.INTENTMAIL_MASTER_KEY_REFERENCE_FILE ? 'reference'
      : process.env.INTENTMAIL_MASTER_KEY_FILE ? 'file' : process.env.INTENTMAIL_MASTER_KEY !== undefined ? 'legacy-environment' : 'default-file' };
}
