import { initDatabase, getDatabase } from '../../src/storage/database.js';
import { withAccessToken, withAccount } from '../../src/security/access.js';
import { readAccessTokenFile } from '../../src/security/credential-file.js';
import { beginArchivePurge, resumeArchivePurge } from '../../src/storage/services/archive-purge.js';
import { captureOriginal } from '../../src/storage/services/source-archive.js';
import { once } from 'node:events';
await initDatabase();
const [mode, account, id, fingerprint] = process.argv.slice(2);
await withAccessToken(readAccessTokenFile(), () => withAccount(Number(account), async () => {
  if (mode === 'publish') {
    const bytes = Buffer.from(fingerprint!, 'base64'); const midpoint = Math.floor(bytes.length / 2);
    const sourceId = await captureOriginal({ accountId: Number(account), folderId: 'INBOX', epoch: '1', remoteId: id! }, (async function* () {
      yield bytes.subarray(0, midpoint); process.send?.({ state: 'staging' }); await once(process, 'message'); yield bytes.subarray(midpoint);
    })());
    process.send?.({ sourceId });
  } else if (mode === 'after-begin') {
    const result = await beginArchivePurge(Number(account), id!, fingerprint!);
    process.send?.({ state: result.state });
    await new Promise<void>(() => { /* Parent kills this process after the durable first phase. */ });
  } else if (mode === 'after-unlink') {
    // Connection-local failure injection exercises the real unlink/receipt boundary.
    const db = getDatabase(); db.function('fixture_crash', () => { process.kill(process.pid, 'SIGKILL'); return 0; });
    db.exec(`CREATE TEMP TRIGGER fixture_crash_after_unlink BEFORE UPDATE OF state ON archive_purge_assets
      WHEN NEW.state='deleted' BEGIN SELECT fixture_crash(); END`);
    process.send?.({ state: 'cleaning' });
    await resumeArchivePurge(Number(account), id!);
  } else throw new Error('Unknown fixture mode');
}));
process.disconnect?.();
