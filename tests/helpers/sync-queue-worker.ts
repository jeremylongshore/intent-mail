// Synthetic process fixture for the durable admission queue; never connects to mail providers.
import { initDatabase, closeDatabase } from '../../src/storage/database.js';
import { runAccountSync } from '../../src/sync/account-lease.js';

await initDatabase();
const accountId = Number(process.argv[2]);
const controller = new AbortController();
let finish: () => void = () => undefined;
process.on('message', message => {
  if (message === 'finish') finish();
  if (message === 'abort') controller.abort();
  if (message !== 'go') return;
  void runAccountSync(accountId, async () => {
    process.send?.({ kind: 'started' });
    await new Promise<void>(resolve => { finish = resolve; });
  }, { signal: controller.signal }).then(() => {
    process.send?.({ kind: 'completed' });
  }, error => {
    process.send?.({ kind: 'rejected', code: error.code ?? error.name });
  }).finally(() => { closeDatabase(); process.disconnect?.(); });
});
process.send?.({ kind: 'ready' });
