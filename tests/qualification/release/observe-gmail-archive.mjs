// Private local half of a pilot observation. Run against an existing built archive.
import { getDatabase, initReadonlyDatabase, closeDatabase } from '../../../dist/storage/database.js';
import { readAccessTokenFile } from '../../../dist/security/credential-file.js';
import { withAccount, withAccessToken, requireAccess } from '../../../dist/security/access.js';
import { accountHealth } from '../../../dist/sync/health.js';
import { compareGmail } from './gmail-inventory.mjs';
import { requireConsent } from '../../../dist/security/oauth-consent.js';
import { getProviderClientForAccount } from '../../../dist/connectors/provider-client.js';
import { GMAIL_MAILBOX_FOLDER } from '../../../dist/connectors/gmail/sync.js';

try {
  const [id, scope, mode, ...extra] = process.argv.slice(2);
  const accountId = Number(id);
  if (extra.length || (mode !== undefined && mode !== '--compare-provider') || !Number.isSafeInteger(accountId) || accountId < 1 ||
      !['mailbox-including-spam-trash', 'mailbox-excluding-spam-trash'].includes(scope)) {
    throw new Error();
  }
  const token = readAccessTokenFile();
  initReadonlyDatabase();
  const receipt = await withAccessToken(token, () => withAccount(accountId, async () => {
    requireAccess('read');
    const db = getDatabase();
    const snapshot = db.transaction(() => {
      const health = accountHealth(accountId);
      if (health.backend !== 'gmail-api' || health.coverage.scope !== scope) throw new Error();
      const last = health.sync.lastDurableSuccessAt;
      const caughtUp = health.coverage.state === 'complete' && last !== null &&
        last <= health.observedAt && health.retention.disconnectedAt === null && !health.purge.pendingJobs;
      const rows = db.prepare(`SELECT remote_id FROM message_sources
        WHERE account_id=? AND folder_id=? AND epoch='' AND present=1 ORDER BY remote_id`).all(accountId, GMAIL_MAILBOX_FOLDER);
      return { accountId, scope, at: Math.floor(health.observedAt / 1000),
        caughtUpAt: caughtUp ? Math.floor(last / 1000) : null, archiveIds: rows.map(row => row.remote_id) };
    });
    if (!mode) return snapshot.deferred();
    if (requireConsent(accountId).profile !== 'archive') throw new Error();
    const localHealth = accountHealth(accountId);
    if (localHealth.backend !== 'gmail-api' || localHealth.coverage.scope !== scope) throw new Error();
    const provider = await getProviderClientForAccount(accountId, 'read');
    return compareGmail(provider.gmail, provider.email, scope, () => snapshot.deferred());
  }));
  console.log(JSON.stringify(receipt));
} catch {
  console.error('Archive observation unavailable. Verify the account, grant, database and Gmail coverage scope.');
  process.exitCode = 1;
} finally {
  closeDatabase();
}
