import { z } from 'zod';
import { endianness } from 'node:os';
import { load as loadVectorExtension } from 'sqlite-vec';
import { DisclosureDeniedError } from '../security/content-policy.js';
import { embeddingPolicy, modelFetch } from '../security/model-transport.js';
import { requireAccount, withAccount } from '../security/access.js';
import { getDatabase } from '../storage/database.js';
import { getEmailById } from '../storage/services/email-storage.js';
import { traceStage } from '../mcp/trace.js';
import { closestMessages, fuseMessageRanks } from './local-ranking.js';
import type { SemanticSearchResults } from './semantic-search.js';

export const embeddingModel = 'all-minilm:latest';
const digest = '1b226e2802dbb772b5fc32a58f103ca1804ef7501331012de126ab22f67475ef';
const vectors = z.object({ embeddings: z.array(z.array(z.number().finite()).length(384)) });

async function embed(inputs: string[], endpoint: string) {
  const policy = embeddingPolicy();
  if (policy.model !== embeddingModel || policy.endpoint !== endpoint) throw new DisclosureDeniedError();
  const call = modelFetch('ollama', true);
  const tags = await call(endpoint + '/api/tags');
  if (!tags.ok || !(await tags.json() as { models: Array<{ name: string; digest: string }> }).models
    .some(m => m.name === embeddingModel && m.digest === digest)) throw new Error('Pinned embedding model unavailable');
  const show = await call(endpoint + '/api/show', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: embeddingModel }) });
  if (!show.ok) throw new Error('Local embedding metadata unavailable');
  const metadata = await show.json() as { remote_host?: unknown; remote_model?: unknown; model_info?: Record<string,unknown> };
  if (metadata.remote_host || metadata.remote_model || !metadata.model_info || !Object.keys(metadata.model_info).length) {
    throw new DisclosureDeniedError();
  }
  const response = await call(endpoint + '/api/embed', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: embeddingModel, input: inputs, truncate: true, keep_alive: '30m', options: { num_thread: 2 } }) });
  if (!response.ok) throw new Error('Local embedding request failed');
  const { embeddings } = vectors.parse(await response.json());
  if (embeddings.length !== inputs.length) throw new Error('Incomplete embedding batch');
  const current = embeddingPolicy();
  if (current.model !== embeddingModel || current.endpoint !== endpoint) throw new DisclosureDeniedError();
  return embeddings.map(row => {
    const norm = Math.hypot(...row);
    if (!Number.isFinite(norm) || norm === 0) throw new Error('Invalid local embedding norm');
    return Float32Array.from(row, value => value / norm);
  });
}

const nativeRanking = new WeakMap<ReturnType<typeof getDatabase>, boolean>();

function rankAccountVectors(accountId: number, query: Float32Array) {
  const db = getDatabase();
  let native = nativeRanking.get(db);
  if (native === undefined) {
    try {
      loadVectorExtension(db);
      native = endianness() === 'LE';
    } catch {
      // The pinned package ships native binaries only for supported platforms.
      native = false;
    }
    nativeRanking.set(db, native);
  }
  const source = `FROM emails e JOIN message_embeddings v ON v.email_id=e.id
    WHERE e.account_id=? AND v.model_digest=?`;
  if (native) {
    const vector = Buffer.from(query.buffer, query.byteOffset, query.byteLength);
    return db.prepare(`SELECT e.id ${source} ORDER BY vec_distance_cosine(v.vector,?), e.id LIMIT 50`)
      .pluck().all(accountId, digest, vector) as number[];
  }
  const rows = db.prepare(`SELECT e.id,v.vector AS embedding ${source}`).iterate(accountId, digest) as
    Iterable<{ id: number; embedding: Buffer }>;
  return closestMessages(query, rows, 50);
}

async function indexMessages(accountId: number, endpoint: string, rebuild: boolean) {
  const db = getDatabase();
  const content = "substr(subject,1,128) || char(10) || substr(COALESCE(body_text,''),1,384)";
  const missing = rebuild ? '' : 'AND v.email_id IS NULL';
  let indexed = 0;
  const pending = db.prepare(`SELECT e.id, ${content} AS text FROM emails e
    LEFT JOIN message_embeddings v ON v.email_id=e.id AND v.model_digest=?
    WHERE e.account_id=? ${missing} AND e.id>? AND e.id<=? ORDER BY e.id LIMIT 8`);
  const save = db.prepare(`INSERT OR REPLACE INTO message_embeddings(email_id,model_digest,vector)
    SELECT id,?,? FROM emails WHERE account_id=? AND id=? AND ${content}=?`);
  let after = 0;
  const high = db.prepare('SELECT COALESCE(MAX(id),0) FROM emails WHERE account_id=?').pluck().get(accountId) as number;
  while (after < high) {
    const batch = (pending.all(digest, accountId, after, high) as Array<{ id: number; text: string }>);
    if (!batch.length) break;
    const embedded = await embed(batch.map(row => row.text), endpoint);
    requireAccount(accountId);
    db.transaction(() => batch.forEach((row,i) => {
      const bytes = Buffer.alloc(384 * 4);
      embedded[i].forEach((value,k) => bytes.writeFloatLE(value,k * 4));
      indexed += save.run(digest, bytes, accountId, row.id, row.text).changes;
    }))();
    after = batch[batch.length - 1].id;
  }
  return { accountId, indexed, model: embeddingModel, modelDigest: digest };
}

/** Replace vectors only after each local inference batch succeeds. */
export function rebuildLocalEmbeddings(accountId: number) {
  return withAccount(accountId, () => indexMessages(accountId, embeddingPolicy().endpoint, true));
}

export function localEmbeddingSearch(query: string, accountId: number, limit: number, minRelevance: number): Promise<SemanticSearchResults> {
  return withAccount(accountId, async () => {
    const started = Date.now();
    const endpoint = embeddingPolicy().endpoint;
    const db = getDatabase();
    await traceStage('index', () => indexMessages(accountId, endpoint, false));
    const [q] = await traceStage('embed', () => embed([query], endpoint));
    requireAccount(accountId);
    const terms = query.match(/[\p{L}\p{N}]+/gu)?.slice(0,32) ?? [];
    return traceStage('rank', () => db.transaction(() => {
      const lexical = terms.length ? db.prepare(`SELECT e.id FROM emails_fts JOIN emails e ON e.id=emails_fts.rowid
        WHERE emails_fts MATCH ? AND e.account_id=? ORDER BY rank,e.id LIMIT 50`).pluck()
        .all(terms.map(word => '"' + word + '"').join(' OR '), accountId) as number[] : [];
      const semantic = rankAccountVectors(accountId, q);
      const ranked = fuseMessageRanks([lexical,semantic],50);
      const max = ranked[0]?.[1] ?? 1;
      const results = ranked.filter(([,score]) => score/max >= minRelevance).slice(0,limit).map(([id,score]) => {
        const email = getEmailById(id)!;
        return { email, relevanceScore: score/max, matchReason: 'Local embedding and full-text rank fusion',
          matchedFields: [], snippet: email.snippet || email.bodyText?.slice(0,200) || '' };
      });
      return { parsedQuery: { originalQuery: query, intent: 'general_search' as const, topics: [], keywords: terms, confidence: 0 },
        results, totalMatches: results.length, executionTimeMs: Date.now()-started };
    })());
  });
}
