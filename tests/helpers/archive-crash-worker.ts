import { initDatabase, getDatabase } from '../../src/storage/database.js';
import { acquireSyncLease, withSyncLease } from '../../src/sync/account-lease.js';
import { captureOriginal } from '../../src/storage/services/source-archive.js';

await initDatabase();
const accountId = Number(process.argv[2]);
const lease = acquireSyncLease(accountId, 1000);
const row = getDatabase().prepare('SELECT expires_at FROM sync_schedule WHERE account_id=?').get(accountId);
await withSyncLease(lease, new AbortController().signal, () => captureOriginal({ accountId, folderId: 'INBOX', epoch: '1', remoteId: 'crash' },
  (async function* () {
    yield Buffer.alloc(128, 1);
    process.send?.({ kind: 'partial', row });
    await new Promise<void>(() => { /* Parent kills this process while the staging file is open. */ });
    yield Buffer.alloc(128, 2);
  })(), { expectedSize: 256 }));
