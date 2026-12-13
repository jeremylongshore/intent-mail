import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changes, type Provider } from './corpus.js';
import { replay } from './replay.js';
import { assertPrivateStatePath } from '../../src/storage/private-state.js';
const { values } = parseArgs({ options: { provider: { type: 'string' }, changes: { type: 'string', default: '10000' }, receipt: { type: 'string' } } });
const count = Number(values.changes); changes(count);
const providers = ['imap', 'gmail', 'graph'] as const;
if (values.provider && !providers.includes(values.provider as Provider)) throw new Error('Unknown fixture provider');
let results: Array<Awaited<ReturnType<typeof replay>>>;
if (values.provider) results = [await replay(values.provider as Provider, count)];
else {
  results = [];
  for (const provider of providers) {
    const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), '--provider', provider, '--changes', String(count)], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME }, stdio: ['ignore', 'pipe', 'inherit'], timeout: 5400000,
    });
    let output = ''; child.stdout.on('data', chunk => { output += String(chunk); });
    const [code] = await once(child, 'exit'); if (code !== 0) throw new Error(`Synthetic ${provider} qualification failed`);
    results.push(...JSON.parse(output));
  }
}
const output = JSON.stringify(results, null, 2);
if (values.receipt) {
  assertPrivateStatePath(dirname(values.receipt), true); assertPrivateStatePath(values.receipt);
  writeFileSync(values.receipt, output + '\n', { flag: 'wx', mode: 0o600 });
}
console.log(output);
