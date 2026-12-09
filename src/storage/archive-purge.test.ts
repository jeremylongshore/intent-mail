import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, unlinkSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fork, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';

const root = mkdtempSync(join(tmpdir(), 'intentmail-purge-')); const mask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const { initDatabase, getDatabase, closeDatabase } = await import('./database.js');
const { runMigrations } = await import('./migrations.js');
const { createAccount } = await import('./services/account-storage.js');
const { upsertEmail, getEmailById, deleteEmail } = await import('./services/email-storage.js');
const { createAttachment } = await import('./services/attachment-storage.js');
const { cacheAttachment } = await import('./services/attachment-cache.js');
const { stageForDeletion, commitDeletions } = await import('./services/deletion-staging.js');
const { upsertFolder, upsertMessageSource } = await import('./services/folder-state.js');
const { captureOriginal, captureArchivePart, commitSourceArchive, readOriginal, readArchivePart } = await import('./services/source-archive.js');
const { previewArchivePurge, beginArchivePurge, resumeArchivePurge, readArchivePurge, listArchivePurges } = await import('./services/archive-purge.js');
const { accountHealth } = await import('../sync/health.js');
const { issueAccessGrant, withAccessToken, withAccount, revokeAccessGrant } = await import('../security/access.js');
const { writeAccessTokenFile } = await import('../security/credential-file.js');
const { approveFixtureAccount } = await import('../../tests/helpers/account-permissions.js');
const { EmailProvider } = await import('../types/account.js');
const { syncAllEmails } = await import('../analytics/sync-to-duckdb.js');
const { withAnalyticsArchive } = await import('../analytics/archive-session.js');
const { queryDuckDB } = await import('../analytics/duckdb.js');
const { mailCommitDeletionsTool } = await import('../mcp/tools/mail-commit-deletions.js');
const { acquireSyncLease, withSyncLease } = await import('../sync/account-lease.js');
const { searchArchivePage } = await import('../search/archive-search.js');
const children = new Set<ChildProcess>(); let sequence = 0;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const blobPath = (bytes: Buffer) => { const sha = hash(bytes); return join(root, 'blobs', 'objects', 'sha256', sha.slice(0, 2), sha.slice(2, 4), sha); };
function account() {
  const id = createAccount({ provider: EmailProvider.IMAP, email: `purge-${++sequence}@example.invalid` }).id;
  approveFixtureAccount(id); upsertFolder({ accountId: id, folderId: 'INBOX', displayName: 'Inbox' });
  const grant = issueAccessGrant({ label: 'synthetic purge', accountIds: [id], capabilities: ['read', 'purge'] });
  return { id, grant, run: <T>(operation: () => T | Promise<T>) => withAccessToken(grant.token, () => withAccount(id, operation)) };
}
async function mail(owner: ReturnType<typeof account>, bytes = Buffer.from(`Subject: unique-${++sequence}\r\n\r\nunique purge body`), remoteId = String(++sequence)) {
  const identity = { accountId: owner.id, folderId: 'INBOX', epoch: '1', remoteId };
  const providerMessageId = 'imap:' + hash(Buffer.from(JSON.stringify(['INBOX', '1', Number(remoteId)])));
  const email = upsertEmail({ accountId: owner.id, providerMessageId, from: { address: 'synthetic@example.invalid' }, to: [],
    subject: `private-subject-${remoteId}`, bodyText: `privatebody${remoteId}`, date: '2026-12-08T00:00:00Z' });
  const source = await captureOriginal(identity, [bytes]);
  getDatabase().transaction(() => {
    commitSourceArchive(owner.id, source, email.id);
    upsertMessageSource({ ...identity, emailId: email.id, present: true });
  }).immediate();
  return { email, source, identity, bytes };
}
async function finish(owner: ReturnType<typeof account>, id: string) {
  for (let turn = 0; turn < 20; turn++) {
    const result = await owner.run(() => resumeArchivePurge(owner.id, id, 1)); if (result.state === 'complete') return result;
  }
  throw new Error('Fixture cleanup did not terminate');
}
function cli(owner: ReturnType<typeof account>, args: string[]) {
  const token = join(root, `token-${owner.id}-${++sequence}`); writeAccessTokenFile(token, owner.grant.token);
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', 'archive', ...args], {
      env: { PATH: process.env.PATH, HOME: root, INTENTMAIL_DB_PATH: join(root, 'mail.db'), INTENTMAIL_ACCESS_TOKEN_FILE: token },
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000,
    }); children.add(child); let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject); child.on('close', code => resolve({ code, stdout, stderr }));
  });
}
beforeAll(async () => { await initDatabase(); runMigrations(); });
afterEach(async () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; }
  children.clear();
});
afterAll(() => { closeDatabase(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });

describe('preview-bound recoverable local archive purge', () => {
  it('lists scoped recovery jobs with bounded continuation and reports pending cleanup in health', async () => {
    const owner = account(), foreign = account(); const a = await mail(owner), b = await mail(owner), c = await mail(foreign);
    const plans = await owner.run(() => [a, b].map(message => previewArchivePurge(owner.id, { emailIds: [message.email.id] })));
    const foreignPlan = await foreign.run(() => previewArchivePurge(foreign.id, { emailIds: [c.email.id] }));
    await owner.run(async () => {
      expect(listArchivePurges(owner.id).items).toEqual([]);
      const first = listArchivePurges(owner.id, { state: 'preview', limit: 1 });
      const second = listArchivePurges(owner.id, { state: 'preview', limit: 1, afterId: first.nextAfterId! });
      expect([...first.items, ...second.items].map(item => item.id).sort()).toEqual(plans.map(plan => plan.id).sort());
      expect(second.nextAfterId).toBeNull();
      expect(() => listArchivePurges(foreign.id)).toThrow('Access denied');
      expect(() => listArchivePurges(owner.id, { limit: 101 })).toThrow();
      await beginArchivePurge(owner.id, plans[0]!.id, plans[0]!.fingerprint);
      const response = JSON.parse((await mailCommitDeletionsTool.handler({ phase: 'list' })).content[0].text);
      expect(response.items.map((item: { id: string }) => item.id)).toEqual([plans[0]!.id]);
      expect(JSON.stringify(response)).not.toContain(foreignPlan.id);
      expect(JSON.stringify(response)).not.toContain(a.email.subject);
      const health = accountHealth(owner.id);
      expect(health.purge.pendingJobs).toBe(1);
      expect(health.diagnostics).toContainEqual(expect.objectContaining({ code: 'ARCHIVE_PURGE_PENDING' }));
      await resumeArchivePurge(owner.id, plans[0]!.id);
      expect(accountHealth(owner.id).purge.pendingJobs).toBe(0);
      expect(listArchivePurges(owner.id).items).toEqual([]);
    });
  });
  it.each(['before-cleanup', 'after-cleanup'])('preserves a concurrent cross-process blob publication %s', async order => {
    const owner = account(), writer = account(); const a = await mail(owner);
    const plan = await owner.run(() => previewArchivePurge(owner.id, { emailIds: [a.email.id] }));
    await owner.run(() => beginArchivePurge(owner.id, plan.id, plan.fingerprint));
    const grant = issueAccessGrant({ label: 'synthetic blob writer', accountIds: [writer.id], capabilities: ['read', 'sync'] });
    const token = join(root, `writer-token-${writer.id}`); writeAccessTokenFile(token, grant.token);
    const child = fork('tests/helpers/archive-purge-worker.ts', ['publish', String(writer.id), 'concurrent', a.bytes.toString('base64')], {
      execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { PATH: process.env.PATH, HOME: root, INTENTMAIL_DB_PATH: join(root, 'mail.db'), INTENTMAIL_ACCESS_TOKEN_FILE: token },
    }); children.add(child);
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 10000);
    try {
      expect((await once(child, 'message', { signal: controller.signal }))[0]).toEqual({ state: 'staging' });
      if (order === 'after-cleanup') { await finish(owner, plan.id); expect(existsSync(blobPath(a.bytes))).toBe(false); }
      const published = once(child, 'message', { signal: controller.signal }); child.send('finish');
      const receipt = (await published)[0] as { sourceId: number };
      if (order === 'before-cleanup') await finish(owner, plan.id);
      expect(readOriginal(writer.id, receipt.sourceId)).toEqual(a.bytes);
      expect((await owner.run(() => readArchivePurge(owner.id, plan.id))).assets)
        .toEqual([{ state: order === 'before-cleanup' ? 'shared' : 'deleted', count: 1 }]);
    } finally { clearTimeout(timer); }
  }, 15000);

  it('refuses irreversible deletion when a caller downgrades SQLite durability', async () => {
    const owner = account(); const a = await mail(owner); const db = getDatabase();
    const plan = await owner.run(() => previewArchivePurge(owner.id, { emailIds: [a.email.id] }));
    expect(db.pragma('synchronous', { simple: true })).toBe(2);
    db.pragma('synchronous=NORMAL');
    try { await expect(owner.run(() => beginArchivePurge(owner.id, plan.id, plan.fingerprint))).rejects.toMatchObject({ code: 'PURGE_DURABILITY_REQUIRED' }); }
    finally { db.pragma('synchronous=FULL'); }
    expect(getEmailById(a.email.id)).not.toBeNull(); expect(existsSync(blobPath(a.bytes))).toBe(true);
    expect((await owner.run(() => readArchivePurge(owner.id, plan.id))).state).toBe('preview');
  });
  it('executes explicit MCP and CLI previews/commits and redacts retained search-page snapshots', async () => {
    const owner = account(); const older = await mail(owner), newer = await mail(owner);
    await owner.run(async () => {
      const page = searchArchivePage({ accountId: owner.id, limit: 1 });
      expect(page.hasMore).toBe(true);
      const preview = JSON.parse((await mailCommitDeletionsTool.handler({ emailIds: [older.email.id, newer.email.id] })).content[0].text);
      expect(preview.state).toBe('preview'); expect(getEmailById(older.email.id)).not.toBeNull();
      const result = JSON.parse((await mailCommitDeletionsTool.handler({ phase: 'commit', planId: preview.id, fingerprint: preview.fingerprint })).content[0].text);
      expect(result.state).toBe('complete');
      const continuation = searchArchivePage({ accountId: owner.id, cursor: page.nextCursor });
      expect(continuation.emails).toHaveLength(1); expect(continuation.emails[0]).toMatchObject({ available: false });
      expect(JSON.stringify(continuation)).not.toContain('private-subject');
      expect(getDatabase().prepare('SELECT payload FROM search_snapshot_items WHERE snapshot_id=?').all(page.snapshotId))
        .toEqual([{ payload: null }, { payload: null }]);
    });
    const next = await mail(owner);
    const previewed = await cli(owner, ['purge-preview', String(owner.id), '--emails', String(next.email.id)]);
    expect(previewed.code, previewed.stderr).toBe(0); const preview = JSON.parse(previewed.stdout);
    const committed = await cli(owner, ['purge-commit', String(owner.id), preview.id, '--confirm', preview.fingerprint]);
    expect(committed.code, committed.stderr).toBe(0); expect(JSON.parse(committed.stdout).state).toBe('complete');
    expect(await owner.run(() => readArchivePurge(owner.id, preview.id))).toMatchObject({ state: 'complete' });
  }, 20000);

  it('rolls back the complete first phase when authority is lost at the deletion boundary', async () => {
    const owner = account(); const a = await mail(owner); const db = getDatabase();
    const plan = await owner.run(() => previewArchivePurge(owner.id, { emailIds: [a.email.id] }));
    db.exec(`CREATE TEMP TRIGGER revoke_at_purge AFTER DELETE ON emails WHEN OLD.id=${a.email.id}
      BEGIN UPDATE access_grants SET revoked_at=1 WHERE id='${owner.grant.grant.id}'; END;`);
    try { await expect(owner.run(() => beginArchivePurge(owner.id, plan.id, plan.fingerprint))).rejects.toThrow('Access denied'); }
    finally { db.exec('DROP TRIGGER revoke_at_purge'); }
    expect(getEmailById(a.email.id)).not.toBeNull(); expect(readOriginal(owner.id, a.source)).toEqual(a.bytes);
    expect((await owner.run(() => readArchivePurge(owner.id, plan.id))).state).toBe('preview');
    expect(db.prepare('SELECT * FROM archive_purge_assets WHERE job_id=?').all(plan.id)).toEqual([]);
    expect(db.prepare('SELECT * FROM archive_purge_suppression WHERE job_id=?').all(plan.id)).toEqual([]);
  });
  it('requires explicit purge authority, rejects provider deletion and binds confirmation to current selected state', async () => {
    const owner = account(), foreign = account(); const a = await mail(owner), b = await mail(foreign);
    expect(() => previewArchivePurge(owner.id, { emailIds: [a.email.id] })).toThrow('Access denied');
    const ordinary = issueAccessGrant({ label: 'ordinary writer', accountIds: [owner.id], capabilities: ['read', 'write', 'sync'] });
    await withAccessToken(ordinary.token, () => withAccount(owner.id, async () => {
      expect(() => previewArchivePurge(owner.id, { emailIds: [a.email.id] })).toThrow('Access denied');
      expect(() => deleteEmail(a.email.id)).toThrow('Access denied'); expect(() => commitDeletions([a.email.id])).toThrow('Access denied');
      await expect(mailCommitDeletionsTool.handler({ emailIds: [a.email.id] })).rejects.toThrow('Access denied');
    }));
    await owner.run(async () => {
      expect(() => previewArchivePurge(owner.id, { emailIds: [b.email.id] })).toThrow('Access denied');
      expect(() => previewArchivePurge(owner.id, { sourceIds: [a.source] })).toThrow('PURGE_SELECT_BOUND_EMAIL');
      expect(() => deleteEmail(a.email.id)).toThrow('preview'); expect(() => commitDeletions([a.email.id])).toThrow('preview');
      await expect(mailCommitDeletionsTool.handler({ emailIds: [a.email.id], deleteFromProvider: true })).rejects.toThrow();
      await expect(mailCommitDeletionsTool.handler({ emailIds: [a.email.id], confirm: true })).rejects.toThrow();
      const preview = previewArchivePurge(owner.id, { emailIds: [a.email.id] });
      await expect(beginArchivePurge(owner.id, preview.id, '0'.repeat(64))).rejects.toMatchObject({ code: 'PURGE_CONFIRMATION_MISMATCH' });
      getDatabase().prepare('UPDATE emails SET subject=? WHERE id=?').run('changed after preview', a.email.id);
      await expect(beginArchivePurge(owner.id, preview.id, preview.fingerprint)).rejects.toMatchObject({ code: 'PURGE_PREVIEW_STALE' });
      const expired = previewArchivePurge(owner.id, { emailIds: [a.email.id] });
      getDatabase().prepare('UPDATE archive_purge_jobs SET expires_at=0 WHERE id=?').run(expired.id);
      await expect(beginArchivePurge(owner.id, expired.id, expired.fingerprint)).rejects.toMatchObject({ code: 'PURGE_PREVIEW_EXPIRED' });
    });
    expect(getEmailById(a.email.id)).not.toBeNull(); expect(readOriginal(owner.id, a.source)).toEqual(a.bytes);
  });

  it('removes originals, cache and indexes, retains shared bytes, and reports backups without inventing expiry', async () => {
    const owner = account(), other = account(); const shared = Buffer.from('shared synthetic original');
    const a = await mail(owner, shared), b = await mail(other, shared);
    const oldBytes = Buffer.from('previous failed MIME version'); const old = await captureOriginal(a.identity, [oldBytes]);
    const part = Buffer.from('shared attachment bytes'); await captureArchivePart(owner.id, a.source, 'part', [part]);
    await captureArchivePart(other.id, b.source, 'part', [part]);
    const attachment = createAttachment({ emailId: a.email.id, filename: 'cache.txt', mimeType: 'text/plain', sizeBytes: 7 });
    const cache = await cacheAttachment(attachment.id, Buffer.from('cached!').toString('base64'));
    stageForDeletion([a.email.id], { backupMime: true });
    const db = getDatabase(); const backup = (db.prepare('SELECT deletion_backup_path path FROM emails WHERE id=?').get(a.email.id) as { path: string }).path;
    db.prepare('INSERT INTO digest_cache(email_id,updated_at,payload) VALUES(?,?,?)').run(a.email.id, 'fixture', 'sensitive derived summary');
    await syncAllEmails(owner.id); await syncAllEmails(other.id);
    const lease = acquireSyncLease(owner.id);
    const preview = await owner.run(() => previewArchivePurge(owner.id, { emailIds: [a.email.id] }));
    expect(preview.affected.sourceIds).toEqual([a.source, old]);
    expect(preview.affected.retainedCopies).toMatchObject({ knownStagingBackups: 1, expiry: null, otherExportsAndBackups: 'untracked', providerMail: 'unchanged' });
    await owner.run(() => beginArchivePurge(owner.id, preview.id, preview.fingerprint));
    expect(getEmailById(a.email.id)).toBeNull(); expect(existsSync(blobPath(oldBytes))).toBe(true);
    expect(db.prepare('SELECT * FROM digest_cache WHERE email_id=?').all(a.email.id)).toEqual([]);
    expect(db.prepare('SELECT rowid FROM emails_fts WHERE rowid=?').all(a.email.id)).toEqual([]);
    await expect(withSyncLease(lease, new AbortController().signal, () => captureOriginal(a.identity, [a.bytes]))).rejects.toMatchObject({ code: 'SYNC_LEASE_LOST' });
    await expect(withAnalyticsArchive(() => queryDuckDB('SELECT COUNT(*) FROM emails_analytics'))).rejects.toMatchObject({ code: 'ARCHIVE_PURGE_PENDING' });
    const completed = await finish(owner, preview.id); expect(completed.assets).toContainEqual({ state: 'shared', count: 2 });
    expect(existsSync(cache)).toBe(false); expect(existsSync(blobPath(oldBytes))).toBe(false);
    expect(readOriginal(other.id, b.source)).toEqual(shared); expect(readArchivePart(other.id, b.source, 'part')).toEqual(part);
    expect(readFileSync(backup, 'utf8')).toContain(a.email.subject);
    expect(await withAnalyticsArchive(() => queryDuckDB('SELECT id FROM emails_analytics WHERE account_id=?', [owner.id]))).toEqual([]);
    expect(await withAnalyticsArchive(() => queryDuckDB('SELECT id FROM emails_analytics WHERE account_id=?', [other.id]))).toEqual([{ id: b.email.id }]);
    await expect(captureOriginal(a.identity, [a.bytes])).rejects.toMatchObject({ code: 'ARCHIVE_SOURCE_PURGED' });
    expect(await owner.run(() => beginArchivePurge(owner.id, preview.id, preview.fingerprint))).toEqual(completed);
    expect(await owner.run(() => resumeArchivePurge(owner.id, preview.id))).toEqual(completed);
    expect(JSON.stringify(db.prepare('SELECT * FROM archive_purge_jobs WHERE id=?').get(preview.id))).not.toContain(a.email.subject);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('requires all historical dependents when removing a Graph canonical copy', async () => {
    const owner = account(); const a = await mail(owner), b = await mail(owner);
    const db = getDatabase(); db.prepare(`INSERT INTO graph_historical_copies(account_id,email_id,canonical_email_id,source_id,immutable_id,plan_hash,evidence_json,resolved_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(owner.id, b.email.id, a.email.id, 'old-id', 'new-id', 'synthetic-plan', '{}', 'now');
    await owner.run(async () => {
      expect(() => previewArchivePurge(owner.id, { emailIds: [a.email.id] })).toThrow('PURGE_SELECT_HISTORICAL_COPIES');
      const plan = previewArchivePurge(owner.id, { emailIds: [a.email.id, b.email.id] });
      await beginArchivePurge(owner.id, plan.id, plan.fingerprint); await resumeArchivePurge(owner.id, plan.id);
    });
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('keeps failed cleanup resumable and refuses a substituted symlink without touching its target', async () => {
    const owner = account(); const a = await mail(owner); const plan = await owner.run(() => previewArchivePurge(owner.id, { emailIds: [a.email.id] }));
    await owner.run(() => beginArchivePurge(owner.id, plan.id, plan.fingerprint));
    const path = blobPath(a.bytes), target = join(root, 'unrelated-target'); writeFileSync(target, 'keep', { mode: 0o600 });
    unlinkSync(path); symlinkSync(target, path);
    await expect(owner.run(() => resumeArchivePurge(owner.id, plan.id))).rejects.toMatchObject({ code: 'UNSAFE_STATE_PATH' });
    expect(readFileSync(target, 'utf8')).toBe('keep'); expect((await owner.run(() => readArchivePurge(owner.id, plan.id))).state).toBe('purging');
    unlinkSync(path); writeFileSync(path, a.bytes, { mode: 0o600 }); await finish(owner, plan.id);
  });

  it.each(['after-begin', 'after-unlink'])('recovers through the actual CLI after SIGKILL %s', async mode => {
    const owner = account(); const a = await mail(owner); const plan = await owner.run(() => previewArchivePurge(owner.id, { emailIds: [a.email.id] }));
    if (mode === 'after-unlink') await owner.run(() => beginArchivePurge(owner.id, plan.id, plan.fingerprint));
    const token = join(root, `crash-token-${owner.id}`); writeAccessTokenFile(token, owner.grant.token);
    const child = fork('tests/helpers/archive-purge-worker.ts', [mode, String(owner.id), plan.id, plan.fingerprint], {
      execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { PATH: process.env.PATH, HOME: root, INTENTMAIL_DB_PATH: join(root, 'mail.db'), INTENTMAIL_ACCESS_TOKEN_FILE: token },
    }); children.add(child); const exited = once(child, 'exit');
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 10000);
    try { await once(child, 'message', { signal: controller.signal }); } finally { clearTimeout(timer); }
    if (mode === 'after-begin') child.kill('SIGKILL');
    expect((await exited)[1]).toBe('SIGKILL');
    expect((await owner.run(() => readArchivePurge(owner.id, plan.id))).state).toBe('purging');
    if (mode === 'after-unlink') expect(existsSync(blobPath(a.bytes))).toBe(false);
    const discovered = await cli(owner, ['purge-list', String(owner.id)]);
    expect(discovered.code, discovered.stderr).toBe(0);
    expect(JSON.parse(discovered.stdout).items.map((item: { id: string }) => item.id)).toEqual([plan.id]);
    const resumed = await cli(owner, ['purge-resume', String(owner.id), plan.id]);
    expect(resumed.code, resumed.stderr).toBe(0); expect(JSON.parse(resumed.stdout).state).toBe('complete');
    expect(resumed.stdout + resumed.stderr).not.toContain(owner.grant.token);
  }, 20000);

  it('allows a replacement authorized grant to resume while revoked and foreign grants are denied', async () => {
    const owner = account(), foreign = account(); const a = await mail(owner);
    const plan = await owner.run(() => previewArchivePurge(owner.id, { emailIds: [a.email.id] }));
    await owner.run(() => beginArchivePurge(owner.id, plan.id, plan.fingerprint)); revokeAccessGrant(owner.grant.grant.id);
    await expect(owner.run(() => resumeArchivePurge(owner.id, plan.id))).rejects.toThrow('Access denied');
    await expect(foreign.run(() => readArchivePurge(foreign.id, plan.id))).rejects.toThrow('Access denied');
    const renewed = issueAccessGrant({ label: 'replacement purge', accountIds: [owner.id], capabilities: ['read', 'purge'] });
    expect((await withAccessToken(renewed.token, () => withAccount(owner.id, () => resumeArchivePurge(owner.id, plan.id)))).state).toBe('complete');
  });
});
