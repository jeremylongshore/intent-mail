import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'intentmail-embedding-test-'));
const mask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const { initDatabase, getDatabase, closeDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { issueAccessGrant, withAccessToken } = await import('./access.js');
const { writeContentPolicy } = await import('./content-policy.js');
const { rebuildLocalEmbeddings } = await import('../ai/local-embedding-search.js');
const { semanticSearch } = await import('../ai/semantic-search.js');
beforeAll(async () => { await initDatabase(); runMigrations(); });
afterAll(() => { vi.unstubAllGlobals(); closeDatabase(); process.umask(mask); rmSync(root, {recursive:true,force:true}); });

it('indexes only authorized messages, reuses vectors, refreshes edits, and removes deleted vectors', async () => {
  const db = getDatabase();
  db.exec(`INSERT INTO accounts(id,provider,backend,email) VALUES
    (1,'imap','imap','owner@example.invalid'),(2,'imap','imap','foreign@example.invalid');
    INSERT INTO emails(id,account_id,provider_message_id,from_address,to_addresses,subject,body_text,date) VALUES
    (1,1,'one','','[]','payment','invoice','2026-01-01'),(2,1,'two','','[]','meeting','calendar','2026-01-02'),
    (3,2,'three','','[]','foreign-canary','foreign-canary','2026-01-03');`);
  const model = 'all-minilm:latest';
  writeContentPolicy(1,{ localEmbedding:{endpoint:'http://127.0.0.1:11434',model,cloudDisabled:true} });
  const grant = issueAccessGrant({label:'synthetic',accountIds:[1],capabilities:['read','ai']});
  const inputs: string[] = [];
  let digest = '1b226e2802dbb772b5fc32a58f103ca1804ef7501331012de126ab22f67475ef';
  vi.stubGlobal('fetch',vi.fn(async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe('error');
    if (url === 'http://127.0.0.1:11434/api/tags') return Response.json({ models:[{name:model,digest}] });
    if (url.endsWith('/api/show')) return Response.json({ model_info: { architecture: 'bert' } });
    expect(url).toBe('http://127.0.0.1:11434/api/embed');
    const batch = JSON.parse(String(init.body)).input as string[];
    inputs.push(...batch);
    return Response.json({ embeddings:batch.map(content => {
      const vec = Array(384).fill(0);
      vec[/invoice|payment|bill/.test(content) ? 0 : 1] = 1;
      return vec;
    }) });
  }));
  const search = () => withAccessToken(grant.token, () => semanticSearch('bill payable',{accountId:1}));
  expect((await search()).results[0].email.id).toBe(1);
  expect(inputs).toEqual(['payment\ninvoice','meeting\ncalendar','bill payable']);
  inputs.length = 0;
  await search();
  expect(inputs).toEqual(['bill payable']);
  db.prepare("UPDATE emails SET body_text='changed' WHERE id=1").run();
  db.prepare('DELETE FROM emails WHERE id=2').run();
  inputs.length = 0;
  expect((await search()).results.map(row=>row.email.id)).toEqual([1]);
  expect(inputs).toEqual(['payment\nchanged','bill payable']);
  expect(db.prepare('SELECT email_id FROM message_embeddings').pluck().all()).toEqual([1]);
  db.prepare("INSERT INTO message_embeddings VALUES(3,'foreign-fixture',zeroblob(1536))").run();
  db.prepare('UPDATE message_embeddings SET vector=zeroblob(1536) WHERE email_id=1').run();
  inputs.length = 0;
  const rebuild = () => withAccessToken(grant.token, () => rebuildLocalEmbeddings(1));
  expect(await rebuild()).toMatchObject({accountId:1,indexed:1});
  expect(inputs).toEqual(['payment\nchanged']);
  expect(db.prepare("SELECT model_digest FROM message_embeddings WHERE email_id=3").pluck().get()).toBe('foreign-fixture');
  const restored = db.prepare('SELECT vector FROM message_embeddings WHERE email_id=1').pluck().get() as Buffer;
  expect(restored.readFloatLE(0)).toBe(1);
  await expect(withAccessToken(grant.token, () => rebuildLocalEmbeddings(2))).rejects.toThrow('Access denied');
  digest = 'other-model';
  inputs.length = 0;
  await expect(search()).rejects.toThrow('Pinned embedding model unavailable');
  expect(inputs).toEqual([]);
  await expect(rebuild()).rejects.toThrow('Pinned embedding model unavailable');
  expect(db.prepare('SELECT vector FROM message_embeddings WHERE email_id=1').pluck().get()).toEqual(restored);

  // Reopen the archive as on a platform without a compatible native extension.
  closeDatabase();
  await initDatabase();
  const unavailable = vi.spyOn(getDatabase(), 'loadExtension').mockImplementation(() => { throw new Error('unsupported platform'); });
  digest = '1b226e2802dbb772b5fc32a58f103ca1804ef7501331012de126ab22f67475ef';
  try {
    expect((await search()).results.map(row => row.email.id)).toEqual([1]);
    expect((await search()).results.map(row => row.email.id)).toEqual([1]);
    expect(unavailable).toHaveBeenCalledTimes(1);
  } finally { unavailable.mockRestore(); }
});
