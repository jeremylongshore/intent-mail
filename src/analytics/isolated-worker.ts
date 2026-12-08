/** Bounded pipe protocol for the isolated native worker. */
import { executeAnalytics } from './worker-engine.js';
async function main(): Promise<void> {
  const chunks: Buffer[] = []; let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 64 * 1024 * 1024) throw new Error('INPUT');
    chunks.push(chunk);
  }
  process.stdout.write(await executeAnalytics(Buffer.concat(chunks).toString('utf8')));
}

main().catch(error => {
  // Native errors can include caller SQL and paths: emit fixed codes only.
  const message = error instanceof Error ? error.message : '';
  const code = message === 'OUTPUT' ? 'OUTPUT' : /out of memory/i.test(message) ? 'MEMORY'
    : /interrupt/i.test(message) ? 'TIMEOUT' : 'QUERY';
  process.stdout.write(JSON.stringify({ error: code }));
  process.exitCode = 1;
});
