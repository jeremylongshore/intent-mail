import { createWriteStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CORPUS_VERSION, FIXTURE_ACCOUNTS, PROFILES, generateMessages, generateChanges } from './corpus.js';
import { CorpusOracle } from './oracle.js';
import { JUDGMENT_VERSION, QUERY_JUDGMENTS } from './queries-v1.js';

async function writeRecords(path: string, records: Iterable<unknown>): Promise<{ count: number; sha256: string }> {
  const output = createWriteStream(path, { flags: 'wx', mode: 0o600 });
  const complete = finished(output);
  // Observe stream errors even when the generator fails before waiting for finish.
  void complete.catch(() => undefined);
  const hash = createHash('sha256'); let count = 0;
  try {
    for (const row of records) {
      const line = JSON.stringify(row) + '\n'; hash.update(line); count++;
      if (!output.write(line)) await once(output, 'drain');
    }
    output.end(); await complete;
    return { count, sha256: hash.digest('hex') };
  } catch (error) { output.destroy(); throw error; }
}

export async function generateCorpusDirectory(output: string, seed: string, profile: keyof typeof PROFILES,
  releaseJudgments = false): Promise<Record<string, unknown>> {
  const size = PROFILES[profile];
  if (!Object.hasOwn(PROFILES, profile) || !size || !seed || seed.length > 256) throw new Error('A valid profile and non-secret seed are required');
  const destination = resolve(output);
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  await mkdir(destination, { mode: 0o700 }); // Refuse overwriting any existing dataset.
  const messages = await writeRecords(join(destination, 'messages.jsonl'), generateMessages(seed, size.messages));
  const changes = await writeRecords(join(destination, 'changes.jsonl'), generateChanges(seed, size.messages, size.changes));
  const oracle = new CorpusOracle(generateMessages(seed, size.messages));
  const baseline = await writeRecords(join(destination, 'expected-baseline.jsonl'), oracle.snapshot());
  const development = QUERY_JUDGMENTS.filter(q => q.split === 'development').map(q => ({ ...q, relevantIds: oracle.relevantIds(q) }));
  const judgments = await writeRecords(join(destination, 'judgments-development.jsonl'), development);
  const heldOut = releaseJudgments ? await writeRecords(join(destination, 'judgments-held-out.jsonl'),
    QUERY_JUDGMENTS.filter(q => q.split === 'held-out').map(q => ({ ...q, relevantIds: oracle.relevantIds(q) }))) : undefined;
  for (const change of generateChanges(seed, size.messages, size.changes)) oracle.apply(change);
  const final = await writeRecords(join(destination, 'expected-after-changes.jsonl'), oracle.snapshot());
  const artifacts = { messages, changes, baseline, judgments, ...(heldOut ? { heldOut } : {}), final };
  const manifest = { version: CORPUS_VERSION, judgmentVersion: JUDGMENT_VERSION, seed, profile,
    syntheticOnly: true, accounts: FIXTURE_ACCOUNTS, heldOutReserved: !releaseJudgments, artifacts,
    digest: createHash('sha256').update(JSON.stringify({ version: CORPUS_VERSION, seed, profile, artifacts })).digest('hex') };
  // No timestamps or machine paths: the manifest and digest are reproducible across hosts.
  await writeFile(join(destination, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const value = (name: string, fallback: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
  const profile = value('--profile', 'standard') as keyof typeof PROFILES;
  const output = value('--out', '.benchmark/corpus-standard');
  const seed = value('--seed', 'intentmail-v1');
  if (!output) throw new Error('--out requires a directory');
  generateCorpusDirectory(output, seed, profile, args.includes('--release-judgments'))
    .then(manifest => console.log(JSON.stringify(manifest, null, 2)))
    .catch(() => { console.error('Corpus generation failed; check arguments, disk space and that the output directory is new'); process.exitCode = 1; });
}
