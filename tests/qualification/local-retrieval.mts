/** Exercise a pinned local embedding model on generated fixtures only. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir, cpus } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { generateMessages } from '../../src/benchmarks/corpus.js';

const model = 'all-minilm:latest';
const digest = '1b226e2802dbb772b5fc32a58f103ca1804ef7501331012de126ab22f67475ef';
const endpoint = 'http://127.0.0.1:11434';
async function checkModel() {
  const response = await fetch(endpoint + '/api/tags', { redirect: 'error', signal: AbortSignal.timeout(10000) });
  assert.ok(response.ok);
  const { models } = await response.json() as { models: Array<{ name: string; digest: string }> };
  assert.equal(models.find(row => row.name === model)?.digest, digest);
}
async function embed(input: string[]): Promise<Float32Array[]> {
  const response = await fetch(endpoint + '/api/embed', { method: 'POST', redirect: 'error',
    signal: AbortSignal.timeout(120000), headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, input, truncate: false, options: { num_thread: 2 } }) });
  assert.ok(response.ok, 'Local embedding request failed: ' + response.status);
  const { embeddings } = await response.json() as { embeddings: number[][] };
  assert.equal(embeddings.length, input.length);
  return embeddings.map(values => {
    assert.ok(values.length === 384 && values.every(Number.isFinite));
    const norm = Math.hypot(...values);
    assert.ok(norm > 0);
    return Float32Array.from(values, value => value / norm);
  });
}

process.umask(0o077);
const root = mkdtempSync(join(tmpdir(), 'intentmail-local-retrieval-'));
const path = join(root, 'vectors.db');
const db = new Database(path);
const corpus = [...generateMessages('local-retrieval-qualification-v1', 1000)];
const probes = [
  ['invoice', 'bill payable'], ['meeting', 'appointment discussion'], ['shipment', 'parcel delivery'],
  ['support', 'assistance request'], ['receipt', 'proof of purchase'], ['travel', 'journey abroad'],
] as const;
try {
  await checkModel();
  db.exec('CREATE TABLE vectors(id INTEGER PRIMARY KEY,account INTEGER NOT NULL,embedding BLOB NOT NULL); CREATE INDEX account_vectors ON vectors(account)');
  const lexical = new Database(':memory:');
  try {
    lexical.exec('CREATE VIRTUAL TABLE messages USING fts5(content, account UNINDEXED)');
    const insert = db.prepare('INSERT INTO vectors VALUES(?,?,?)');
    const insertText = lexical.prepare('INSERT INTO messages(rowid,content,account) VALUES(?,?,?)');
    const start = performance.now();
    for (let i = 0; i < corpus.length; i += 16) {
      const batch = corpus.slice(i, i + 16);
      const contents = batch.map(m => m.subject + '\n' + m.text);
      const embeddings = await embed(contents);
      db.transaction(() => batch.forEach((m, j) => {
        insert.run(i + j + 1, m.accountId, Buffer.from(embeddings[j].buffer));
        insertText.run(i + j + 1, contents[j], m.accountId);
      }))();
    }
    const indexMs = Math.round(performance.now() - start);
    const results = [];
    const lexicalQuery = lexical.prepare('SELECT rowid FROM messages WHERE messages MATCH ? AND account=? ORDER BY rank,rowid LIMIT 50');
    for (const [topic, query] of probes) {
      const [q] = await embed([query]);
      const lexicalIds = lexicalQuery.pluck().all(query.split(' ').map(word => '"' + word + '"').join(' OR '), 1) as number[];
      const rows = db.prepare('SELECT id,embedding FROM vectors WHERE account=?').all(1) as Array<{ id: number; embedding: Buffer }>;
      const semanticIds = rows.map(({id, embedding}) => {
        let similarity = 0;
        for (let k = 0; k < q.length; k++) similarity += q[k] * embedding.readFloatLE(k * 4);
        return { id, similarity };
      }).sort((a,b) => b.similarity - a.similarity || a.id - b.id).slice(0,50).map(r => r.id);
      const scores = new Map<number, number>();
      for (const list of [lexicalIds, semanticIds]) list.forEach((id,i) => scores.set(id,(scores.get(id) ?? 0) + 1 / (61+i)));
      const top = [...scores].sort((a,b) => b[1]-a[1] || a[0]-b[0]).slice(0,10).map(([id]) => id);
      assert.ok([...lexicalIds, ...semanticIds, ...top].every(id => corpus[id-1].accountId === 1));
      results.push({ topic, query, lexicalRelevantAt10: lexicalIds.slice(0,10).filter(id=>corpus[id-1].topic===topic).length,
        hybridRelevantAt10: top.filter(id=>corpus[id-1].topic===topic).length });
    }
    await checkModel();
    console.log(JSON.stringify({ model, digest, corpusCount: corpus.length,
      corpusSha256: createHash('sha256').update(corpus.map(m=>m.mimeSha256).join('\n')).digest('hex'),
      dimensions: 384, vectorDatabaseBytes: statSync(path).size, indexMs, cpu: cpus()[0]?.model,
      threads: 2, account: 1, results }, null, 2));
  } finally { lexical.close(); }
} finally { db.close(); rmSync(root, { recursive: true, force: true }); }
