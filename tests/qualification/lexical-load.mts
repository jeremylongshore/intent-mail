/** Four concurrent search clients and a fifth process applying synthetic mail upserts. */
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir, cpus, availableParallelism, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { fixtureMessage, generateMessages } from '../../src/benchmarks/corpus.js';

const seed = 'lexical-100k-v1';
const count = 100000;
const role = process.argv[2];
const root = role ? undefined : mkdtempSync(join(tmpdir(),'intentmail-lexical-'));
if (root) process.env.INTENTMAIL_DB_PATH = join(root,'intentmail.db');
const { initDatabase, getDatabase, closeDatabase } = await import('../../src/storage/database.js');
const { issueAccessGrant, withAccessToken } = await import('../../src/security/access.js');
const { searchArchivePage } = await import('../../src/search/archive-search.js');
const { upsertEmail } = await import('../../src/storage/services/email-storage.js');
type Sample = { latency: number; hit: boolean; exact: boolean; index: number };
type Reader = { samples: Sample[]; start: number; end: number; maxRssKiB: number };
type Writer = { commits: number[]; maxRssKiB: number };
function p95(values: number[]) {
  const sorted = values.slice().sort((a,b) => a-b);
  return sorted[Math.ceil(sorted.length*0.95)-1];
}
function linuxMemoryScope() {
  if (process.platform !== 'linux') return null;
  const relative = readFileSync('/proc/self/cgroup','utf8').split('\n').find(line => line.startsWith('0::'))?.slice(3);
  if (!relative) return null;
  const directory = join('/sys/fs/cgroup',relative);
  function value(file: string) {
    try { return readFileSync(join(directory,file),'utf8').trim(); }
    catch { return null; }
  }
  return { memoryMax:value('memory.max'), swapMax:value('memory.swap.max'), peakBytes:value('memory.peak') };
}
async function worker() {
  await initDatabase();
  const startSignal = new Promise<void>(resolve => process.once('message', () => resolve()));
  process.send!('ready');
  await startSignal;
  if (role === 'writer') {
    const commits: number[] = [];
    const until = Date.now() + 120000;
    let done = false;
    process.once('message', () => { done = true; });
    while (!done && Date.now() < until) {
      const m = fixtureMessage(seed,count+commits.length);
      upsertEmail({ accountId:m.accountId,providerMessageId:m.providerId,from:{address:'sync@example.invalid'},
        to:[],subject:m.subject,bodyText:m.text,date:m.date,hasAttachments:m.hasAttachments });
      commits.push(Date.now());
      await delay(10);
    }
    process.send!({ commits, maxRssKiB: process.resourceUsage().maxRSS });
  } else {
    const start = Date.now();
    const samples: Sample[] = [];
    for (let i=0;i<25;i++) {
      // The 100 target IDs are independent of ranker outputs; forwarded IDs are disambiguated by account.
      const index = (11731 + (Number(role)*25+i)*7919) % count;
      const expected = fixtureMessage(seed,index);
      const before = performance.now();
      const page = await withAccessToken(process.env.FIXTURE_GRANT!, () => searchArchivePage({
        accountId: expected.accountId, query: '"'+expected.subject+'"', hasAttachments:expected.hasAttachments, limit:10,
      }));
      const latency = performance.now()-before;
      samples.push({ index, latency, hit:page.emails.some(email=>email.providerMessageId===expected.providerId),
        exact:page.total===1 && page.emails.every(email=>email.accountId===expected.accountId &&
          email.hasAttachments===expected.hasAttachments && email.providerMessageId===expected.providerId) });
    }
    process.send!({samples,start,end:Date.now(),maxRssKiB:process.resourceUsage().maxRSS});
  }
  closeDatabase();
  process.disconnect!();
}
async function run() {
  await initDatabase();
  (await import('../../src/storage/migrations.js')).runMigrations();
  const db=getDatabase();
  for(const [id,provider,backend] of [[1,'gmail','gmail-api'],[2,'imap','imap'],[3,'outlook','microsoft-graph']]) {
    db.prepare('INSERT INTO accounts(id,provider,backend,email) VALUES(?,?,?,?)').run(id,provider,backend,'synthetic-'+id+'@example.invalid');
  }
  const grant=issueAccessGrant({label:'synthetic load clients',accountIds:[1,2,3],capabilities:['read']});
  const insert=db.prepare("INSERT INTO emails(account_id,provider_message_id,from_address,to_addresses,subject,body_text,date,has_attachments,labels) VALUES(?,?,'seed@example.invalid','[]',?,?,?,?,?)");
  const hash=createHash('sha256');
  const build=performance.now();
  db.transaction(()=>{
    for(const m of generateMessages(seed,count)) {
      hash.update(m.mimeSha256);
      insert.run(m.accountId,m.providerId,m.subject,m.text,m.date,Number(m.hasAttachments),JSON.stringify(m.folderIds));
    }
  })();
  db.pragma('wal_checkpoint(TRUNCATE)');
  const buildMs=performance.now()-build;
  const dbBytes=statSync(process.env.INTENTMAIL_DB_PATH!).size;
  closeDatabase();
  const children=['writer','0','1','2','3'].map(name => fork(fileURLToPath(import.meta.url),[name],{
    execArgv:['--import','tsx'], env:{...process.env,FIXTURE_GRANT:grant.token},stdio:['ignore','ignore','inherit','ipc'] }));
  try {
    const outcomes=children.map(child=>new Promise<Reader|Writer>((resolve,reject)=>{
      child.on('error',reject);
      child.on('message',msg=>{ if(msg!=='ready') resolve(msg as Reader|Writer); });
      child.on('exit',code=>reject(new Error('Child exited without a result: '+code)));
    }));
    const allResults=Promise.all(outcomes);
    // Attached immediately so an early child failure cannot become an unhandled rejection.
    void allResults.catch(() => {});
    // Observe any worker failure immediately, including failures before it becomes ready.
    const ready=Promise.all(children.map(child=>new Promise<void>((resolve,reject)=>{
      child.once('message',msg=>msg==='ready'?resolve():reject(new Error('Expected ready')));
      child.once('exit',()=>reject(new Error('Worker exited before start')));
    })));
    await Promise.race([ready,allResults]);
    const cacheProbe = fileURLToPath(new URL('./evict-fixture-cache.py', import.meta.url));
    const cacheResidency = JSON.parse(execFileSync('python3', [cacheProbe, process.env.INTENTMAIL_DB_PATH!], { encoding:'utf8' }));
    children.forEach(child=>child.send('go'));
    const readers=await Promise.all(outcomes.slice(1)) as Reader[];
    children[0].send('stop');
    const [writer]=await allResults as [Writer,...Reader[]];
    const overlap=writer.commits.filter(t=>t>=Math.max(...readers.map(r=>r.start))&&t<=Math.min(...readers.map(r=>r.end))).length;
    const samples=readers.flatMap(r=>r.samples);
    assert.equal(new Set(samples.map(s=>s.index)).size,100);
    assert.ok(overlap>0,'No sync commits overlapped all four readers');
    console.log(JSON.stringify({ corpusCount:count,seed,corpusSha256:hash.digest('hex'),databaseBytes:dbBytes,buildMs,
      cpu:cpus()[0]?.model,availableCpus:availableParallelism(),hostMemoryBytes:totalmem(),cgroup:linuxMemoryScope(),node:process.version,
      cacheState:'Fresh reader connections. Linux cache eviction requested for the clean synthetic DB immediately before concurrent work. Open connections may retain SQLite metadata pages.', cacheResidency,
      readers:readers.length,queries:samples.length,lookupRecallAt10:samples.filter(s=>s.hit).length/samples.length,
      exactFilterMatches:samples.filter(s=>s.exact).length,firstQueryMs:readers.map(r=>r.samples[0].latency),
      warmP95Ms:p95(readers.flatMap(r=>r.samples.slice(1).map(s=>s.latency))),syncCommits:writer.commits.length,
      commitsOverlappingAllReaders:overlap,readerMaxRssKiB:readers.map(r=>r.maxRssKiB),writerMaxRssKiB:writer.maxRssKiB},null,2));
  } finally { children.forEach(child=>{ if(child.exitCode===null) child.kill(); }); }
}
try { if(role) await worker(); else await run(); }
finally { closeDatabase(); if(root) rmSync(root,{recursive:true,force:true}); }
