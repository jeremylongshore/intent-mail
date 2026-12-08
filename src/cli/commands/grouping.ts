import { initDatabase, closeDatabase } from '../../storage/database.js';
import { runMigrations } from '../../storage/migrations.js';
import { withAccessToken, withAccount, requireAccess } from '../../security/access.js';
import { readAccessTokenFile } from '../../security/credential-file.js';
import { getMessageGroup, rebuildMessageEvidence, setMessageGrouping } from '../../storage/services/message-groups.js';
import { runAccountMaintenance } from '../../sync/account-lease.js';
import { GroupingError, type GroupKind } from '../../grouping/groups.js';

type Request = { action: 'read'; emailId: number; kind: GroupKind; accountIds?: number[] }
  | { action: 'rebuild'; accountId: number; limit: number; refreshEmailId?: number }
  | { action: 'set'; emailId: number; expectedRevision: number; duplicatesEnabled: boolean; threadsEnabled: boolean };
export async function grouping(request: Request): Promise<void> {
  const token = readAccessTokenFile(); await initDatabase();
  try {
    runMigrations();
    await withAccessToken(token, async () => {
      requireAccess('read');
      if (request.action === 'read') {
        if (!['duplicates', 'thread'].includes(request.kind)) throw new GroupingError('GROUP_INVALID');
        console.log(JSON.stringify(getMessageGroup(request.emailId, request.kind, request.accountIds)));
      } else if (request.action === 'set') {
        requireAccess('write'); console.log(JSON.stringify(setMessageGrouping(request.emailId, request)));
      } else {
        requireAccess('sync');
        await withAccount(request.accountId, async () => {
          console.log(JSON.stringify(await runAccountMaintenance(request.accountId, () => rebuildMessageEvidence(request.accountId, request.limit, request.refreshEmailId))));
        });
      }
    });
  } finally { closeDatabase(); }
}
