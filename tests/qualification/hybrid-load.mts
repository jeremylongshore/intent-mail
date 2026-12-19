/** Benchmark private copies of the lookup-quality fixture with four clients and a collector writer. */
import assert from 'node:assert/strict';
import { fork,execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir,availableParallelism } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { lookupQuestions } from './lookup-fixture.mts';
import { generateMessages } from '../../src/benchmarks/corpus.js';

type Sample = {started:number;finished:number;ms:number;hits:number;questionIndex:number;targetRank:number|null};
type Outcome = {samples:Sample[];commits:number[];probeIds:number[];peakKiB:number};
const role = process.env.INTENTMAIL_HYBRID_FIXTURE_CHILD;
const {initDatabase,closeDatabase} = await import('../../src/storage/database.js');
const {withAccessToken} = await import('../../src/security/access.js');
const {semanticSearch} = await import('../../src/ai/semantic-search.js');
const {upsertEmail} = await import('../../src/storage/services/email-storage.js');

async function child() {
  await initDatabase();
  const samples:Sample[] = [];
  const commits:number[] = [];
  const probeIds:number[]=[];
  let stopped = false;
  process.on('message',message=>{if(message==='stop') stopped=true;});
  const go = new Promise<void>(resolve=>process.once('message',()=>resolve()));
  process.send!('ready');
  await go;
  if (role === 'writer') {
    for (const m of generateMessages('hybrid-sync-v1',10000)) {
      if (stopped) break;
      const email=upsertEmail({accountId:1,providerMessageId:'writer-'+m.id,from:{address:'fixture@example.invalid'},
        to:[],subject:m.subject,bodyText:m.text,date:m.date,hasAttachments:m.hasAttachments});
      assert.ok(email.id);
      probeIds.push(email.id);
      commits.push(Date.now());
      await delay(500);
    }
  } else {
    const reader = Number(role);
    for (const { query, target, index } of lookupQuestions.filter(item => item.index % 4 === reader)) {
      const started = Date.now();
      const before = performance.now();
      const result = await withAccessToken(process.env.FIXTURE_READ_GRANT!, () =>
        semanticSearch(query, { accountId: 1, limit: 10, minRelevance: 0 }));
      const ms = performance.now() - before;
      const rank = result.results.findIndex(row => row.email.providerMessageId === target) + 1;
      samples.push({ started, finished: Date.now(), ms, hits: result.results.length, questionIndex: index, targetRank: rank || null });
    }
  }
  closeDatabase();
  process.send!({samples,commits,probeIds,peakKiB:process.resourceUsage().maxRSS},()=>process.disconnect!());
}

// Operate on a disposable copy of the previously indexed synthetic fixture.
async function run(path:string) {
  process.umask(0o077);
  const root=mkdtempSync(join(tmpdir(),'intentmail-hybrid-load-'));
  const fixture=join(root,'synthetic.db');
  const workers:ReturnType<typeof fork>[]=[];
  try {
    const source=new Database(path,{readonly:true,fileMustExist:true});
    try { await source.backup(fixture); } finally { source.close(); }
    const db=new Database(fixture);
    let count:number;
    let grant:string;
    let model:string;
    try {
      assert.deepEqual(db.prepare('SELECT id,email FROM accounts').all(),[{id:1,email:'synthetic@example.invalid'}]);
      count=db.prepare('SELECT count(*) FROM emails').pluck().get() as number;
      assert.ok(count===1000 || count===100000);
      assert.equal(db.prepare('SELECT count(*) FROM message_embeddings').pluck().get(),count);
      const digests=db.prepare('SELECT DISTINCT model_digest FROM message_embeddings').pluck().all();
      assert.deepEqual(digests,['1b226e2802dbb772b5fc32a58f103ca1804ef7501331012de126ab22f67475ef']);
      model=String(digests[0]);
      // Only the already indexed documents are ranked. Writer rows and all queries are generated here.
      assert.equal(db.prepare('SELECT count(*) FROM emails e LEFT JOIN message_embeddings v ON e.id=v.email_id WHERE v.email_id IS NULL OR e.account_id<>1').pluck().get(),0);
    } finally { db.close(); }
    // Initialize in a separate process because IntentMail captures its database path on module import.
    const env={...process.env,INTENTMAIL_DB_PATH:fixture};
    grant=execFileSync(process.execPath,['--import','tsx','--input-type=module','-e',`
      import {initDatabase,closeDatabase} from './src/storage/database.ts';
      import {issueAccessGrant} from './src/security/access.ts';
      import {writeContentPolicy} from './src/security/content-policy.ts';
      await initDatabase();
      writeContentPolicy(1,{localEmbedding:{endpoint:'http://127.0.0.1:11434',model:'all-minilm:latest',cloudDisabled:true}});
      console.log(issueAccessGrant({label:'hybrid load fixture',accountIds:[1],capabilities:['read','ai']}).token);
      closeDatabase();`],{env,encoding:'utf8',stdio:['ignore','pipe','inherit']}).trim();
    const ready:Promise<void>[]=[];
    const outcomes:Promise<Outcome>[]=[];
    for(const name of ['writer','0','1','2','3']) {
      const proc=fork(fileURLToPath(import.meta.url),[],{execArgv:['--import','tsx'],
        env:{...env,FIXTURE_READ_GRANT:grant,INTENTMAIL_HYBRID_FIXTURE_CHILD:name},stdio:['ignore','ignore','inherit','ipc']});
      workers.push(proc);
      ready.push(new Promise((resolve,reject)=>{
        proc.once('message',msg=>msg==='ready'?resolve():reject(new Error('Invalid worker handshake')));
        proc.once('error',reject); proc.once('exit',()=>reject(new Error('Worker exited during startup')));
      }));
      outcomes.push(new Promise((resolve,reject)=>{
        proc.on('message',msg=>{if(msg!=='ready') resolve(msg as Outcome);});
        proc.once('error',reject);proc.once('exit',()=>reject(new Error('Worker exited without results')));
      }));
    }
    const all=Promise.all(outcomes);
    void all.catch(()=>{});
    await Promise.race([Promise.all(ready),all]);
    workers.forEach(proc=>proc.send('go'));
    const readers=await Promise.race([Promise.all(outcomes.slice(1)),all]);
    workers[0].send('stop');
    const [writer]=await all;
    const samples=readers.flatMap(r=>r.samples);
    assert.deepEqual(samples.map(s => s.questionIndex).sort((a,b) => a-b), lookupQuestions.map(q => q.index));
    assert.ok(samples.every(s=>s.hits===10));
    const overlap=writer.commits.filter(t=>t>=Math.max(...readers.map(r=>r.samples[0].started)) &&
      t<=Math.min(...readers.map(r=>r.samples.at(-1)!.finished))).length;
    assert.ok(overlap>0);
    const verify=new Database(fixture,{readonly:true});
    let indexedWrites=0;
    try {
      const indexed=verify.prepare('SELECT 1 FROM message_embeddings WHERE email_id=?');
      indexedWrites=writer.probeIds.filter(id=>indexed.get(id)).length;
      assert.ok(indexedWrites>0,'No newly committed messages entered the incremental vector index');
    } finally { verify.close(); }
    const scope=readFileSync('/proc/self/cgroup','utf8').split('\n').find(line=>line.startsWith('0::'))?.slice(3);
    const memoryFile=(name:string)=>scope ? readFileSync(join('/sys/fs/cgroup',scope,name),'utf8').trim() : null;
    const sorted=samples.map(s=>s.ms).sort((a,b)=>a-b);
    console.log(JSON.stringify({count,modelDigest:model,archiveClientCpus:availableParallelism(),
      archiveClientMemoryMax:memoryFile('memory.max'),archiveClientSwapMax:memoryFile('memory.swap.max'),
      archiveClientPeakBytes:memoryFile('memory.peak'),inference:'existing loopback Ollama daemon outside client cgroup',readers:4,queries:100,writerCommits:writer.commits.length,
      overlappingCommits:overlap,indexedWrites,recallAt10:samples.filter(s=>s.targetRank!==null).length/samples.length,p95Ms:sorted[94],maxMs:sorted.at(-1),peakReaderKiB:Math.max(...readers.map(r=>r.peakKiB)),
      writerPeakKiB:writer.peakKiB,cache:'prebuilt index; pages warmed by fixture validation',samples},null,2));
  } finally {
    await Promise.all(workers.map(proc=>new Promise<void>(resolve=>{
      if(proc.exitCode!==null || proc.signalCode!==null) return resolve();
      proc.once('exit',()=>resolve());proc.kill();
    })));
    rmSync(root,{recursive:true,force:true});
  }
}
if(role) await child();
else await run(process.argv[2]);
