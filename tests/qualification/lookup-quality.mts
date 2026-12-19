/** Synthetic known-item judgments fixed independently of the two rankings. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateMessages } from '../../src/benchmarks/corpus.js';

const sites = ['Ashford', 'Bellgrove', 'Cedarbank', 'Dunwick', 'Eastport', 'Fernhill', 'Goldmere', 'Hartwell', 'Ivydale', 'Juniper'];
// Each record describes a distinct event at one named site. Each question asks for that record.
const scenarios = [
  ['Boiler service', 'The heating technician replaced the pressure valve.', 'Who fixed the heater at'],
  ['Freight delay', 'The pallet missed the overnight truck and will arrive on Thursday.', 'Why is the delivery late at'],
  ['Invoice correction', 'Accounts payable removed the duplicate charge and issued a credit.', 'Which bill was adjusted at'],
  ['Lift inspection', 'The elevator passed its annual safety examination.', 'Did the passenger hoist pass its check at'],
  ['Access badge return', 'The contractor handed the key card back to reception.', 'Where was the building pass turned in at'],
  ['Room reservation', 'The auditorium is booked for the staff briefing next Wednesday.', 'Which space was set aside for the team meeting at'],
  ['Water shutoff', 'Plumbing repairs require the main supply to be closed overnight.', 'Why will the taps run dry at'],
  ['Roof leak', 'Rain entered through damaged flashing above the attic.', 'What caused the wet ceiling at'],
  ['Catering order', 'Lunch for the training group includes vegetarian sandwiches.', 'What food was arranged for the class at'],
  ['Network outage', 'A broken fiber link interrupted the internet connection.', 'Why did broadband go down at'],
] as const;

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
  const judgments: Array<{ index: number; target: string; query: string }> = [];
  const fingerprint = createHash('sha256');
  db.transaction(() => {
    for (const m of generateMessages('lookup-distractors-v1',count - 100)) {
      insert.run(m.id,m.subject,m.text);
      fingerprint.update(m.mimeSha256);
    }
    for (const site of sites) for (const [subject, text, question] of scenarios) {
      const target = 'event-' + judgments.length;
      insert.run(target,site + ' ' + subject,text);
      judgments.push({ index:judgments.length,target,query:question + ' ' + site + '?' });
      fingerprint.update(JSON.stringify([target,site,subject,text,question]));
    }
  })();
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
    indexed:db.prepare('SELECT count(*) FROM message_embeddings').pluck().get(),fingerprint:fingerprint.digest('hex'),
    lexical:score('lexical'),lexicalLeg:score('lexicalLeg'),hybrid:score('hybrid'),ranks},null,2));
  // An optional new destination preserves this synthetic index for the concurrent load qualification.
  if (process.argv[3]) {
    const snapshot = join(root,'completed.db');
    await db.backup(snapshot);
    linkSync(snapshot,process.argv[3]);
  }
} finally { closeDatabase(); rmSync(root,{recursive:true,force:true}); }
