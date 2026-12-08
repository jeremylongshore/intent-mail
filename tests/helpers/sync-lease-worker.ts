// Synthetic subprocess fixture: no provider connection or real mail.
import { initDatabase, closeDatabase, getDatabase } from '../../src/storage/database.js';
import { acquireSyncLease, withSyncLease, releaseSyncLease } from '../../src/sync/account-lease.js';
import { commitFolderPage } from '../../src/storage/services/folder-state.js';
import { acquireIdleLease, releaseIdleLease } from '../../src/sync/idle-lease.js';

await initDatabase();
const accountId = Number(process.argv[2]);
try {
  const idle = process.argv[4] === 'idle';
  const lease = idle ? acquireIdleLease(accountId) : acquireSyncLease(accountId, Number(process.argv[3] ?? 30000));
  if (!lease) throw Object.assign(new Error('No idle slot'), { code: 'SYNC_IDLE_CAPACITY' });
  const row = getDatabase().prepare(`SELECT expires_at FROM ${idle ? 'sync_idle_leases' : 'sync_schedule'} WHERE account_id=?`).get(accountId);
  process.send?.({ kind: 'acquired', lease, row });
  process.on('message', message => {
    if (message !== 'commit' && message !== 'partial') return;
    if (!('epoch' in lease)) {
      releaseIdleLease(lease); process.send?.({ kind: 'completed' }); closeDatabase(); process.disconnect?.(); return;
    }
    try {
      withSyncLease(lease, new AbortController().signal, () => commitFolderPage(accountId, 'INBOX', 0,
        { kind: 'imap', uidValidity: '1', lastUid: 1 }, () => {
          if (message === 'partial') {
            getDatabase().prepare("UPDATE mail_folders SET display_name='partial write' WHERE account_id=?").run(accountId);
            process.send?.({ kind: 'partial' });
            // The parent kills this process while an actual SQLite write transaction is open.
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
          }
        }));
      process.send?.({ kind: 'committed' });
    } catch (error) { process.send?.({ kind: 'rejected', code: (error as { code: string }).code }); }
    releaseSyncLease(lease); closeDatabase(); process.disconnect?.();
  });
} catch (error) {
  process.send?.({ kind: 'rejected', code: (error as { code: string }).code });
  closeDatabase(); process.disconnect?.();
}
