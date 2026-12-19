// Writes private folder-qualified IDs to stdout only after a successful paired observation.
import { getDatabase, initReadonlyDatabase, closeDatabase } from '../../../dist/storage/database.js';
import { readAccessTokenFile } from '../../../dist/security/credential-file.js';
import { withAccount, withAccessToken, requireAccess } from '../../../dist/security/access.js';
import { requireConsent } from '../../../dist/security/oauth-consent.js';
import { getProviderClientForAccount } from '../../../dist/connectors/provider-client.js';
import { accountHealth } from '../../../dist/sync/health.js';
import { compareGraph } from './graph-inventory.mjs';

try {
  const [id, ...folders] = process.argv.slice(2);
  const accountId = Number(id);
  if (!Number.isSafeInteger(accountId) || accountId < 1 || !folders.length ||
      folders.some(folder => !folder || folder.length > 2048) || new Set(folders).size !== folders.length) throw new Error();
  const token = readAccessTokenFile();
  initReadonlyDatabase();
  const receipt = await withAccessToken(token, () => withAccount(accountId, async () => {
    requireAccess('read');
    if (accountHealth(accountId).backend !== 'microsoft-graph' || requireConsent(accountId).profile !== 'archive') throw new Error();
    const db = getDatabase();
    const selected = db.prepare('SELECT 1 FROM mail_folders WHERE account_id=? AND folder_id=? AND selected=1');
    const checkScope = () => {
      if (folders.some(folder => !selected.get(accountId, folder))) throw new Error();
    };
    checkScope();
    const provider = await getProviderClientForAccount(accountId, 'read');
    return compareGraph(provider.outlook, provider.email, folders, db.transaction(() => {
      checkScope();
      const health = accountHealth(accountId);
      const last = health.sync.lastDurableSuccessAt;
      const ready = health.coverage.state === 'complete' && last !== null && last <= health.observedAt &&
        health.retention.disconnectedAt === null && !health.purge.pendingJobs;
      const present = db.prepare("SELECT remote_id FROM message_sources WHERE account_id=? AND folder_id=? AND epoch='immutable' AND present=1");
      const archiveIds = folders.flatMap(folder => present.all(accountId, folder).map(row => JSON.stringify([folder, row.remote_id])));
      return { accountId, folders, at: Math.floor(health.observedAt / 1000), caughtUpAt: ready ? Math.floor(last / 1000) : null, archiveIds: archiveIds.sort() };
    }).deferred);
  }));
  console.log(JSON.stringify(receipt));
} catch {
  console.error('Graph observation unavailable. Verify archive enrollment, selected folders and stable provider inventory.');
  process.exitCode = 1;
} finally {
  closeDatabase();
}
