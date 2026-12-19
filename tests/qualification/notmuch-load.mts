/** Compare the same 100k MIME fixtures and 100 exact lookups with notmuch's offline CLI. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { generateMessages, fixtureMessage } from '../../src/benchmarks/corpus.js';

const exec = promisify(execFile);
const root = mkdtempSync(join(tmpdir(), 'intentmail-notmuch-fixture-'));
const seed = 'lexical-100k-v1';
const binary = process.argv[2] ?? 'notmuch';
const count = 100000;
const config = (id: number) => join(root, 'account-' + id + '.conf');
const mail = (id: number) => join(root, 'mail-' + id);
const run = (id: number, args: string[]) => exec(binary, ['--config=' + config(id), ...args], { timeout:120000 });
const save = (m: ReturnType<typeof fixtureMessage>) =>
  writeFileSync(join(mail(m.accountId),'new',m.providerId),Buffer.from(m.mimeBase64,'base64'), {flag:'wx',mode:0o600});
try {
  const version = (await exec(binary,['--version'])).stdout.trim();
  for (const id of [1,2,3]) {
    for (const part of ['cur','new','tmp']) mkdirSync(join(mail(id),part),{recursive:true,mode:0o700});
    writeFileSync(config(id),'[database]\npath='+mail(id)+'\n[user]\nname=Synthetic\nprimary_email=synthetic@example.invalid\n[new]\ntags=inbox\n',{mode:0o600});
  }
  const hash=createHash('sha256');
  for (const m of generateMessages(seed,count)) { save(m); hash.update(m.mimeSha256); }
  const indexStart=performance.now();
  for (const id of [1,2,3]) await run(id,['new','--quiet']);
  const indexMs=performance.now()-indexStart;
  const indexSizes=await Promise.all([1,2,3].map(id=>exec('du',['-sb',join(mail(id),'.notmuch')])));
  const indexBytes=indexSizes.reduce((n,r)=>n+Number(r.stdout.split(/\s/)[0]),0);
  const counts=await Promise.all([1,2,3].map(async id=>Number((await run(id,['count','*'])).stdout)));
  assert.equal(counts.reduce((a,b)=>a+b,0),count);
  let done=false;
  const commits:number[]=[];
  const writer=async()=>{
    let index=count;
    while(!done) {
      const m=fixtureMessage(seed,index++);
      save(m);
      await run(m.accountId,['new','--quiet']);
      commits.push(Date.now());
    }
  };
  const read=async(reader:number)=>{
    const start=Date.now();
    const samples=[];
    for(let i=0;i<25;i++){
      const index=(11731+(reader*25+i)*7919)%count;
      const m=fixtureMessage(seed,index);
      const query='subject:"'+m.subject+'" AND '+(m.hasAttachments?'tag:attachment':'(NOT tag:attachment)');
      const before=performance.now();
      const result=await run(m.accountId,['search','--format=json','--output=files',query]);
      const files=JSON.parse(result.stdout) as string[];
      const expected=join(mail(m.accountId),'new',m.providerId);
      samples.push({ms:performance.now()-before,hit:files.slice(0,10).includes(expected),exact:files.length===1&&files[0]===expected});
    }
    return {start,end:Date.now(),samples};
  };
  const writing=writer();
  // Observe failures immediately, even if the four search clients are still running.
  void writing.catch(() => {});
  const workers=await Promise.all([0,1,2,3].map(read)).finally(async ()=>{
    done=true;
    await writing;
  });
  const overlap=commits.filter(t=>t>=Math.max(...workers.map(r=>r.start))&&t<=Math.min(...workers.map(r=>r.end))).length;
  assert.ok(overlap>0);
  const samples=workers.flatMap(r=>r.samples);
  const warm=workers.flatMap(r=>r.samples.slice(1).map(s=>s.ms)).sort((a,b)=>a-b);
  const cgroup=readFileSync('/proc/self/cgroup','utf8').trim().split('::')[1];
  const group=join('/sys/fs/cgroup',cgroup);
  console.log(JSON.stringify({version,seed,corpusCount:count,corpusSha256:hash.digest('hex'),indexMs,indexBytes,
    availableCpus:availableParallelism(),memoryMax:readFileSync(join(group,'memory.max'),'utf8').trim(),
    peakBytes:readFileSync(join(group,'memory.peak'),'utf8').trim(),readers:4,queries:samples.length,
    exactFilterMatches:samples.filter(s=>s.exact).length,lookupRecallAt10:samples.filter(s=>s.hit).length/samples.length,
    firstQueryMs:workers.map(r=>r.samples[0].ms),warmP95Ms:warm[Math.ceil(.95*warm.length)-1],
    syncCommits:commits.length,commitsOverlappingAllReaders:overlap,cacheState:'OS cache warm after indexing. Each query starts a new notmuch CLI process.'},null,2));
} finally {rmSync(root,{recursive:true,force:true});}
