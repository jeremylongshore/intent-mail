/** Synthetic known-item judgments fixed independently of the two rankings. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { populateLookups } from './lookup-fixture.mts';

const count = Number(process.argv[2] ?? 1000);
assert.ok(count === 1000 || count === 100000);
const root = mkdtempSync(join(tmpdir(), 'intentmail-lookup-quality-'));
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const { initDatabase, getDatabase, closeDatabase } = await import('../../src/storage/database.js');
const { runMigrations } = await import('../../src/storage/migrations.js');
const { issueAccessGrant, withAccessToken } = await import('../../src/security/access.js');
const { writeContentPolicy } = await import('../../src/security/content-policy.js');
const { semanticSearch } = await import('../../src/ai/semantic-search.js');
const { searchArchivePage } = await import('../../src/search/archive-search.js');

try {
  await initDatabase();
  runMigrations();
  const db = getDatabase();
  db.exec("INSERT INTO accounts(id,provider,backend,email) VALUES(1,'imap','imap','synthetic@example.invalid')");
  const insert = db.prepare("INSERT INTO emails(account_id,provider_message_id,from_address,to_addresses,subject,body_text,date) VALUES(1,?,'fixture@example.invalid','[]',?,?,'2026-01-01')");
  const { judgments, fingerprint } = db.transaction(() =>
    populateLookups(count, (id, subject, text) => { insert.run(id, subject, text); }))();
  const model = 'all-minilm:latest';
  writeContentPolicy(1,{localEmbedding:{endpoint:'http://127.0.0.1:11434',model,cloudDisabled:true}});
  const grant = issueAccessGrant({label:'synthetic lookup benchmark',accountIds:[1],capabilities:['read','ai']});
  const lexicalCandidates = db.prepare(`SELECT e.provider_message_id FROM emails_fts
    JOIN emails e ON e.id=emails_fts.rowid WHERE emails_fts MATCH ? AND e.account_id=?
    ORDER BY rank,e.id LIMIT 10`).pluck();
  const ranks = [];
  for (const {index,target,query} of judgments) {
    const lexical = await withAccessToken(grant.token, () => searchArchivePage({accountId:1,query,limit:10}));
    const hybrid = await withAccessToken(grant.token, () => semanticSearch(query,{accountId:1,limit:10,minRelevance:0}));
    const rank = (ids: Array<string|undefined>) => ids.includes(target) ? ids.indexOf(target)+1 : null;
    // Score the lexical leg of fusion too, so query parsing alone cannot explain a gain.
    const terms = query.match(/[\p{L}\p{N}]+/gu) ?? [];
    const disjunction = terms.map(term => '"' + term + '"').join(' OR ');
    const lexicalLeg = lexicalCandidates.all(disjunction,1) as string[];
    ranks.push({index, lexicalLeg:rank(lexicalLeg), lexical:rank(lexical.emails.map(m=>m.providerMessageId)),hybrid:rank(hybrid.results.map(m=>m.email.providerMessageId))});
  }
  function score(engine: 'lexical'|'lexicalLeg'|'hybrid') {
    const sum = ranks.reduce((s,row) => {
      const r = row[engine];
      return { hits:s.hits + Number(r !== null), gain:s.gain + (r ? 1/Math.log2(r+1) : 0) };
    },{hits:0,gain:0});
    return { recallAt10:sum.hits/ranks.length, ndcgAt10:sum.gain/ranks.length };
  }
  console.log(JSON.stringify({count,questions:ranks.length,model,modelDigest:db.prepare('SELECT DISTINCT model_digest FROM message_embeddings').pluck().all(),
    indexed:db.prepare('SELECT count(*) FROM message_embeddings').pluck().get(),fingerprint,
    lexical:score('lexical'),lexicalLeg:score('lexicalLeg'),hybrid:score('hybrid'),ranks},null,2));
  // An optional new destination preserves this synthetic index for the concurrent load qualification.
  if (process.argv[3]) {
    const snapshot = join(root,'completed.db');
    await db.backup(snapshot);
    linkSync(snapshot,process.argv[3]);
  }
} finally { closeDatabase(); rmSync(root,{recursive:true,force:true}); }
