import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { imapServer, testTls } from '../helpers/imap-server.js';
import { body, changes, date, folders, oracle, original, part, sha, sourceKey, world, type Phase, type Provider } from './corpus.js';
import type { WorkerConfig } from './worker.js';

/** Run in a fresh process: config is read only after the private DB path is installed. */
export async function replay(provider: Provider, count: number) {
  const events = changes(count); const root = mkdtempSync(join(tmpdir(), 'intentmail-provider-qualification-'));
  process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db'); process.env.INTENTMAIL_MASTER_KEY = 'd'.repeat(64);
  const mask = process.umask(); const started = Date.now();
  const database = await import('../../src/storage/database.js'); await database.initDatabase();
  const db = database.getDatabase(); (await import('../../src/storage/migrations.js')).runMigrations();
  const { createAccount } = await import('../../src/storage/services/account-storage.js');
  const { issueAccessGrant } = await import('../../src/security/access.js');
  const { writeAccessTokenFile } = await import('../../src/security/credential-file.js');
  const { approveFixtureAccount } = await import('../helpers/account-permissions.js');
  const { readOriginal, readArchivePart } = await import('../../src/storage/services/source-archive.js');
  const { accountHealth } = await import('../../src/sync/health.js');
  const account = createAccount({ provider: (provider === 'graph' ? 'outlook' : provider) as never, email: `synthetic-${provider}@example.invalid`,
    ...(provider === 'imap' ? {} : { tokens: { accessToken: 'synthetic', refreshToken: 'synthetic', expiresAt: '2099-01-01T00:00:00Z' } }) });
  approveFixtureAccount(account.id, 'archive');
  const grant = issueAccessGrant({ label: 'synthetic read-only qualification', accountIds: [account.id], capabilities: ['read', 'sync'] });
  const tokenPath = join(root, 'access-token'); writeAccessTokenFile(tokenPath, grant.token);
  const logPath = join(root, 'calls.jsonl'); writeFileSync(logPath, '', { mode: 0o600 });
  let server: Awaited<ReturnType<typeof imapServer>> | undefined;
  let tls: ReturnType<typeof testTls> | undefined; let sequence = 0;
  const crashReceipts: Array<Record<string, unknown>> = []; const phases: Array<Record<string, unknown>> = [];
  const current = () => ({ rows: (db.prepare('SELECT COUNT(*) n FROM emails WHERE account_id=?').get(account.id) as { n: number }).n,
    cursor: sha(JSON.stringify(db.prepare('SELECT folder_id,revision,cursor_json FROM sync_cursors WHERE account_id=? ORDER BY folder_id').all(account.id))) });
  const setPhase = (phase: Phase) => {
    if (!server) return;
    const state = world(count, phase); server.boxes.clear();
    for (const folder of folders) server.boxes.set(folder, { epoch: Number(state.epoch(folder)), next: state.next.get(folder)!,
      messages: [...state.messages.values()].filter(m => m.present && m.folder === folder).map(m => ({ uid: m.uid, raw: original(m.id), date: new Date(date), flags: m.seen ? ['\\Seen'] : [] })) });
  };
  async function child(phase: Phase, fault = '') {
    process.stderr.write(`[${provider}] ${count} changes: phase ${phase}, ${fault || 'collect'}\n`);
    const receipt = join(root, `receipt-${++sequence}.json`), configPath = join(root, `config-${sequence}.json`);
    const config: WorkerConfig = { provider, count, accountId: account.id, phase, fault, log: logPath, receipt };
    writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
    const proc = fork(fileURLToPath(new URL('./worker.ts', import.meta.url)), [configPath], {
      execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { PATH: process.env.PATH, HOME: root, INTENTMAIL_DB_PATH: join(root, 'mail.db'), INTENTMAIL_MASTER_KEY: 'd'.repeat(64),
        INTENTMAIL_ACCESS_TOKEN_FILE: tokenPath, QUALIFICATION_PASSWORD: 'synthetic' },
    });
    let stderr = ''; proc.stderr!.on('data', data => { stderr = (stderr + String(data)).slice(-12000); });
    const exit = once(proc, 'exit'); let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill('SIGKILL'); }, 1800000);
    let result: unknown[]; try { result = await exit; } finally { clearTimeout(timer); }
    assert.equal(timedOut, false, 'Qualification child timed out');
    if (['transaction', 'cursor', 'after-commit'].includes(fault)) {
      assert.equal(result[1], 'SIGKILL', stderr); assert.ok(existsSync(receipt), 'Kill was not at the requested boundary');
      const atCrash = JSON.parse(readFileSync(receipt, 'utf8')); const recovered = current();
      assert.equal(atCrash.inTransaction, fault !== 'after-commit'); assert.ok(atCrash.rows >= 3);
      if (fault === 'after-commit') assert.deepEqual(recovered, { rows: atCrash.rows, cursor: atCrash.cursor });
      else {
        assert.equal(recovered.rows, 0, 'Uncommitted messages leaked');
        if (fault === 'cursor') {
          const cursor = db.prepare('SELECT revision FROM sync_cursors WHERE account_id=? AND folder_id=?').get(account.id, atCrash.cursorFolder) as { revision: number } | undefined;
          assert.ok((cursor?.revision ?? 0) < atCrash.cursorRevision, 'Uncommitted cursor leaked');
        }
      }
      assert.deepEqual(db.pragma('integrity_check'), [{ integrity_check: 'ok' }]); assert.deepEqual(db.pragma('foreign_key_check'), []);
      crashReceipts.push({ boundary: fault, signal: result[1], rowsInside: atCrash.rows, recoveredRows: recovered.rows, rollbackVerified: fault !== 'after-commit', durableCursorVerified: fault === 'after-commit' });
      // Only after confirmed process death, simulate elapsed lease time. The next collector still uses normal fenced admission.
      db.prepare('UPDATE sync_schedule SET expires_at=0 WHERE account_id=?').run(account.id);
    } else { assert.equal(result[0], 0, stderr); assert.equal(JSON.parse(readFileSync(receipt, 'utf8')).caughtUp, true); }
  }
  function verify(phase: Phase) {
    const expected = oracle(provider, count, phase);
    const sources = db.prepare('SELECT s.id,s.folder_id,s.epoch,s.remote_id,s.sha256,s.email_id,s.parse_status,e.provider_message_id,e.flags FROM archive_sources s JOIN emails e ON e.id=s.email_id AND e.account_id=s.account_id WHERE s.account_id=?').all(account.id) as Array<{ id: number; folder_id: string; epoch: string; remote_id: string; sha256: string; email_id: number; parse_status: string; provider_message_id: string; flags: string }>;
    assert.equal(sources.length, expected.sources.size, 'Missing or duplicate preserved sources');
    let attachmentCount = 0, preservedParts = 0;
    for (const source of sources) {
      const wanted = expected.sources.get(sourceKey(source.folder_id, source.epoch, source.remote_id)); assert.ok(wanted, 'Unexpected source identity');
      assert.equal(source.sha256, wanted.hash); assert.equal(source.parse_status, 'parsed'); assert.ok(source.email_id);
      assert.equal(source.provider_message_id, wanted.providerId, 'Preserved source is bound to the wrong normalized message');
      assert.equal(source.flags, phase > 0 && wanted.id < count * .1 ? 'SEEN' : '', 'Normalized flags differ from the event history');
      assert.equal(sha(readOriginal(account.id, source.id)), wanted.hash, 'Original bytes differ');
      const parts = db.prepare('SELECT part_id FROM archive_parts WHERE source_id=?').all(source.id) as Array<{ part_id: string }>;
      const bytes = part(wanted.id);
      const expectedParts = [...(provider === 'gmail' ? [Buffer.from(body(wanted.id))] : []), ...(bytes ? [bytes] : [])];
      assert.deepEqual(parts.map(p => sha(readArchivePart(account.id, source.id, p.part_id))).sort(), expectedParts.map(sha).sort());
      preservedParts += parts.length; attachmentCount += Number(!!bytes);
    }
    const normalized = db.prepare('SELECT provider_message_id FROM emails WHERE account_id=?').all(account.id) as Array<{ provider_message_id: string }>;
    assert.deepEqual(normalized.map(row => row.provider_message_id).sort(), [...expected.normalized].sort(), 'Missing or duplicate normalized messages');
    const memberships = db.prepare('SELECT folder_id,epoch,remote_id FROM message_sources WHERE account_id=? AND present=1').all(account.id) as Array<{ folder_id: string; epoch: string; remote_id: string }>;
    assert.deepEqual(memberships.map(s => sourceKey(s.folder_id, s.epoch, s.remote_id)).sort(), [...expected.memberships].sort(), 'Current folder membership differs');
    assert.equal((db.prepare("SELECT COUNT(*) n FROM sync_quarantine WHERE account_id=? AND status IN ('blocked','retry')").get(account.id) as { n: number }).n, 0);
    const health = accountHealth(account.id); assert.equal(health.coverage.state, 'complete');
    assert.deepEqual(db.pragma('foreign_key_check'), []);
    const summary = { phase, messages: normalized.length, sources: sources.length, attachmentParts: attachmentCount, preservedParts, currentMemberships: memberships.length,
      lostMessages: 0, duplicateSourceIdentities: 0, originalsVerified: sources.length, coverage: health.coverage.state };
    phases.push(summary); return summary;
  }
  try {
    if (provider === 'imap') {
      tls = testTls(); server = await imapServer(tls); setPhase(0);
      (await import('../../src/storage/services/imap-profile.js')).saveImapProfile(account.id, {
        host: '127.0.0.1', port: server.port, tls: 'implicit', user: account.email, readOnly: true,
        password: { kind: 'env', name: 'QUALIFICATION_PASSWORD' }, ca: tls.cert.toString(),
      }, { backfillDays: 36500, pageSize: 100, maxPages: 100 });
    }
    for (const fault of ['transaction', 'cursor', 'after-commit']) await child(0, fault);
    await child(0); verify(0);
    setPhase(1); server?.failNextFetch(1); await child(1, 'retry'); verify(1);
    setPhase(2); await child(2); verify(2);
    await child(2); const replayed = verify(2); assert.deepEqual(replayed, phases.at(-2));
    const calls = readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { method?: string; fault?: string });
    if (server) {
      assert.ok(server.failures.length > 0, 'Transient IMAP fault was not exercised');
      const writes = server.commands.filter(c => /^(SELECT|STORE|UID STORE|MOVE|UID MOVE|COPY|UID COPY|APPEND|EXPUNGE|UID EXPUNGE|CREATE|DELETE|RENAME|CLOSE)$/.test(c.verb)); assert.deepEqual(writes, []);
      assert.ok(server.commands.some(c => c.verb === 'EXAMINE')); assert.ok(server.commands.filter(c => c.verb === 'UID FETCH' && c.args.includes('BODY')).every(c => c.args.includes('BODY.PEEK[')));
      assert.deepEqual([...server.boxes].map(([folder, box]) => [folder, box.messages.map(m => [m.uid, sha(m.raw), m.flags])]), [...world(count, 2).next.keys()].map(folder => [folder,
        [...world(count, 2).messages.values()].filter(m => m.present && m.folder === folder).map(m => [m.uid, sha(original(m.id)), m.seen ? ['\\Seen'] : []])]));
    } else {
      assert.ok(calls.some(c => c.fault === 'transient')); assert.ok(calls.some(c => c.fault === 'expired-cursor'));
      assert.ok(calls.filter(c => c.method).every(c => c.method === 'GET'));
    }
    return { kind: 'synthetic-provider-qualification', version: 1, provider, changes: count, corpusHash: sha(JSON.stringify(events)),
      elapsedMs: Date.now() - started, crashes: crashReceipts, phases, writeCalls: 0, observedReadCalls: server?.commands.length ?? calls.filter(c => c.method).length,
      expiredCursor: provider === 'imap' ? 'UIDVALIDITY changed for Archive' : 'provider rejection followed by rescan',
      leaseRecovery: 'Dead fixture lease expiry simulated only after confirmed SIGKILL', liveMailboxVerified: false };
  } finally { await server?.close(); tls?.cleanup(); database.closeDatabase(); process.umask(mask); rmSync(root, { recursive: true, force: true }); }
}
