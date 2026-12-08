import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

const root = mkdtempSync(join(tmpdir(), 'intentmail-health-'));
const mask = process.umask();
const dbPath = join(root, 'mail.db');
process.env.INTENTMAIL_DB_PATH = dbPath;
process.env.INTENTMAIL_MASTER_KEY = 'e'.repeat(64);
const { initDatabase, getDatabase, closeDatabase, initReadonlyDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { createAccount } = await import('../storage/services/account-storage.js');
const { EmailProvider } = await import('../types/account.js');
const { accountHealth } = await import('./health.js');
const { upsertFolder } = await import('../storage/services/folder-state.js');
const { issueAccessGrant, withAccessToken, withAccount } = await import('../security/access.js');
const { mailHealthTool } = await import('../mcp/tools/mail-health.js');
const { runAccountSync, runAccountMaintenance, runAccountProviderMaintenance, acquireSyncLease, releaseSyncLease } = await import('./account-lease.js');
const { startTurnHealth, finishTurnHealth } = await import('./turn-health.js');
const now = Date.now();
const disk = () => ({ availableBytes: 1024 ** 3, totalBytes: 2 * 1024 ** 3, availableInodes: 1000 });
const opts = { now, sampleDisk: disk };
const canary = 'DO_NOT_LOG_subject_body_address@example.invalid';
let n = 0;
function account(provider = EmailProvider.IMAP) {
  return createAccount({ provider, email: `health-${++n}@example.invalid`, ...(provider === EmailProvider.IMAP ? {} : {
    tokens: { accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', expiresAt: '2099-01-01T00:00:00Z' },
  }) }).id;
}
function folder(id: number, key = canary) { upsertFolder({ accountId: id, folderId: key, displayName: canary, selected: true }); }
function gmail(phase = 'ready', includeSpamTrash = true) {
  const id = account(EmailProvider.GMAIL); folder(id, 'gmail:mailbox');
  getDatabase().prepare('INSERT INTO sync_cursors(account_id,folder_id,kind,cursor_json,revision) VALUES(?,?,?,?,1)')
    .run(id, 'gmail:mailbox', 'gmail', JSON.stringify({ kind: 'gmail', historyId: '10', archiveVersion: 1, phase, includeSpamTrash }));
  return id;
}
function codes(id: number, extra = {}) { return accountHealth(id, { ...opts, ...extra }).diagnostics.map(d => d.code); }
function imap(status = 'complete', phase = 'ready') {
  const id = account(); folder(id); const cycle = randomUUID();
  getDatabase().prepare('INSERT INTO imap_sync_jobs VALUES(?,1,?)').run(id, JSON.stringify({ cycle, folders: [canary], index: phase === 'ready' ? 1 : 0, failed: status === 'failed' ? 1 : 0, selection: canary, phase }));
  getDatabase().prepare('INSERT INTO imap_folder_inventory(account_id,folder_id,generation,status,reason) VALUES(?,?,?,?,?)').run(id, canary, cycle, status, canary);
  return id;
}
function completeAt(id: number, time = now) { getDatabase().prepare('UPDATE accounts SET last_sync_at=? WHERE id=?').run(new Date(time).toISOString(), id); }
async function cli(id: number, token: string, command = 'doctor', path = dbPath) {
  const tokenPath = join(root, `grant-${++n}`); writeFileSync(tokenPath, token, { mode: 0o600 });
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', command, String(id)], {
      env: { PATH: process.env.PATH, HOME: root, INTENTMAIL_DB_PATH: path, INTENTMAIL_ACCESS_TOKEN_FILE: tokenPath },
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000,
    });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', b => { stdout += b; }); child.stderr.on('data', b => { stderr += b; });
    child.on('error', reject); child.on('close', code => resolve({ code, stdout, stderr }));
  });
}
beforeAll(async () => { await initDatabase(); runMigrations(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
afterAll(() => { closeDatabase(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });

describe('content-free archive health', () => {
  it('distinguishes unknown coverage, stale durable completion, partial turns and maintenance', async () => {
    const id = account(); expect(codes(id)).toContain('COVERAGE_UNKNOWN');
    expect(codes(id)).toContain('SYNC_NEVER_COMPLETED');
    completeAt(id, now - 7200000);
    await runAccountSync(id, async () => ({ caughtUp: false }));
    const before = accountHealth(id, opts);
    expect(before.sync.lastAttempt?.outcome).toBe('partial');
    expect(before.sync.lagMs).toBe(7200000); expect(codes(id)).toContain('SYNC_STALE');
    await runAccountMaintenance(id, async () => ({ caughtUp: true }));
    await runAccountProviderMaintenance(id, async () => ({ caughtUp: true }));
    expect(accountHealth(id, opts).sync).toEqual(before.sync);
    expect(getDatabase().prepare('SELECT COUNT(*) count FROM sync_turn_health WHERE account_id=?').get(id)).toEqual({ count: 3 });
  });

  it('reports interrupted attempts and fences stale-worker receipts', () => {
    const id = account(); const first = acquireSyncLease(id); startTurnHealth(first, 'sync');
    getDatabase().prepare('UPDATE sync_schedule SET expires_at=1 WHERE account_id=?').run(id);
    expect(codes(id)).toContain('SYNC_INTERRUPTED');
    const second = acquireSyncLease(id); startTurnHealth(second, 'sync');
    finishTurnHealth(first, 'sync', 'complete');
    expect(accountHealth(id, opts).sync.lastAttempt?.outcome).toBe('running');
    finishTurnHealth(second, 'sync', 'partial'); releaseSyncLease(second);
    expect(accountHealth(id, opts).sync.lastAttempt?.outcome).toBe('partial');
  });

  it('records failed and cancelled collector outcomes without error text', async () => {
    const failed = account();
    await expect(runAccountSync(failed, async () => { throw new Error(canary); })).rejects.toThrow(canary);
    expect(codes(failed)).toContain('SYNC_FAILED');
    const cancelled = account(); const controller = new AbortController();
    await expect(runAccountSync(cancelled, async () => { controller.abort(); controller.signal.throwIfAborted(); }, { signal: controller.signal })).rejects.toThrow();
    expect(accountHealth(cancelled, opts).sync.lastAttempt?.outcome).toBe('cancelled');
    expect(JSON.stringify(accountHealth(failed, opts))).not.toContain(canary);
  });

  it('aggregates current IMAP folder coverage and names failures without folder names', () => {
    const complete = imap(); completeAt(complete);
    expect(accountHealth(complete, opts).coverage).toMatchObject({ state: 'complete', folders: { complete: 1 }, progress: { completed: 1, total: 1 } });
    const partial = imap('partial', 'sync'); expect(codes(partial)).toContain('COVERAGE_PARTIAL');
    const failed = imap('failed'); expect(codes(failed)).toContain('FOLDER_FAILED');
    const db = getDatabase();
    db.prepare("UPDATE imap_folder_inventory SET generation='old' WHERE account_id=?").run(complete);
    expect(accountHealth(complete, opts).coverage.state).toBe('partial');
    expect(JSON.stringify(accountHealth(failed, opts))).not.toContain(canary);
  });

  it('keeps Gmail mailbox scope explicit and quarantined messages incomplete', () => {
    const id = gmail('ready', false); completeAt(id);
    expect(accountHealth(id, opts).coverage).toMatchObject({ state: 'complete', scope: 'mailbox-excluding-spam-trash', progress: { unit: 'mailbox', completed: 1 } });
    const db = getDatabase();
    db.prepare(`INSERT INTO sync_quarantine(account_id,folder_id,epoch,remote_id,reason,status,first_failed_at,last_failed_at)
      VALUES(?,'gmail:mailbox','',?,?,'blocked',?,?)`).run(id, canary, canary, now, now);
    expect(accountHealth(id, opts)).toMatchObject({ coverage: { state: 'partial' }, queue: { blockedItems: 1 } });
    db.prepare("UPDATE sync_quarantine SET status='retry' WHERE account_id=?").run(id);
    expect(accountHealth(id, opts).queue.retryItems).toBe(1);
    const backfill = gmail('backfill'); expect(accountHealth(backfill, opts).coverage.state).toBe('partial');
    db.prepare(`UPDATE sync_cursors SET cursor_json=json_set(cursor_json,'$.pending',json(?)) WHERE account_id=?`).run(JSON.stringify({ ids: [canary], endHistoryId: '20' }), backfill);
    expect(accountHealth(backfill, opts).queue.pendingMessages).toBe(1);
    expect(JSON.stringify(accountHealth(backfill, opts))).not.toContain(canary);
  });

  it('requires current immutable Graph cursors and distinguishes discovery from complete empty accounts', () => {
    const id = account(EmailProvider.OUTLOOK); const cycle = randomUUID();
    const job = { phase: 'ready', cycle, migrationAfter: 0, migrationUntil: 0, queue: [], seen: [], folders: [], index: 0, reset: false, archiveVersion: 1 };
    const db = getDatabase(); db.prepare('INSERT INTO graph_sync_jobs VALUES(?,1,?)').run(id, JSON.stringify(job));
    expect(accountHealth(id, opts).coverage.state).toBe('complete');
    folder(id);
    db.prepare('UPDATE graph_sync_jobs SET state_json=? WHERE account_id=?').run(JSON.stringify({ ...job, folders: [canary], index: 1 }), id);
    expect(accountHealth(id, opts).coverage.state).toBe('partial');
    db.prepare('INSERT INTO graph_folder_inventory VALUES(?,?,?,1)').run(id, canary, cycle);
    db.prepare('INSERT INTO sync_cursors(account_id,folder_id,kind,cursor_json,revision) VALUES(?,?,?,?,1)').run(id, canary, 'graph', JSON.stringify({ kind: 'graph', link: 'https://graph.microsoft.com/v1.0/me/mailFolders/synthetic/messages/delta', phase: 'delta', identity: 'immutable', cycle }));
    expect(accountHealth(id, opts).coverage).toMatchObject({ state: 'complete', folders: { complete: 1 } });
    db.prepare("UPDATE sync_cursors SET cursor_json=json_set(cursor_json,'$.cycle','old') WHERE account_id=?").run(id);
    expect(accountHealth(id, opts).coverage.state).toBe('partial');
    db.prepare("UPDATE graph_sync_jobs SET state_json=json_set(state_json,'$.phase','discover') WHERE account_id=?").run(id);
    expect(accountHealth(id, opts).coverage.progress.total).toBeNull();
  });

  it('reports invalid and oversized state as unavailable instead of complete', () => {
    const id = gmail(); const db = getDatabase();
    db.prepare("UPDATE sync_cursors SET cursor_json='{}' WHERE account_id=?").run(id);
    expect(codes(id)).toContain('COVERAGE_INVALID');
    db.prepare('UPDATE sync_cursors SET cursor_json=? WHERE account_id=?').run(JSON.stringify({ data: 'x'.repeat(8 * 1024 * 1024 + 1) }), id);
    expect(codes(id)).toContain('COVERAGE_INVALID');
  });

  it('distinguishes refresh due from failed consent and never decrypts legacy tokens', () => {
    const id = gmail(); const db = getDatabase();
    db.prepare('UPDATE accounts SET access_token=NULL,refresh_token=NULL WHERE id=?').run(id);
    expect(codes(id)).toContain('CREDENTIALS_MISSING');
    db.prepare('UPDATE accounts SET access_token=?,token_expires_at=? WHERE id=?').run(canary, new Date(now - 1).toISOString(), id);
    const before = db.prepare('SELECT access_token,token_enc_version FROM accounts WHERE id=?').get(id);
    expect(codes(id)).toContain('TOKEN_REFRESH_DUE'); expect(codes(id)).not.toContain('AUTH_REQUIRED');
    db.prepare("INSERT INTO sync_schedule(account_id,failure_code) VALUES(?,'AUTH_REQUIRED')").run(id);
    expect(codes(id)).toContain('AUTH_REQUIRED');
    expect(db.prepare('SELECT access_token,token_enc_version FROM accounts WHERE id=?').get(id)).toEqual(before);
  });

  it('names capacity failures without writing probes or leaking filesystem exceptions', () => {
    const id = account();
    expect(codes(id, { sampleDisk: () => ({ ...disk(), availableBytes: 0 }) })).toContain('DISK_FULL');
    expect(codes(id, { sampleDisk: () => ({ ...disk(), availableInodes: 0 }) })).toContain('DISK_FULL');
    expect(codes(id, { sampleDisk: () => ({ ...disk(), availableBytes: 1 }) })).toContain('DISK_LOW');
    const sampleDisk = () => { throw new Error(canary); };
    expect(codes(id, { sampleDisk })).toContain('DISK_UNAVAILABLE');
    expect(JSON.stringify(accountHealth(id, { ...opts, sampleDisk }))).not.toContain(canary);
  });

  it('keeps missing recovery evidence unverified, preserves last success age through failures', () => {
    const id = account(); expect(codes(id)).toContain('BACKUP_UNVERIFIED'); expect(codes(id)).toContain('RESTORE_UNVERIFIED');
    const db = getDatabase();
    db.prepare('INSERT INTO recovery_health VALUES(?,?,?,?,?,?)').run(id, 'backup', now, 'failed', now - 3600000, 'a'.repeat(64));
    expect(codes(id)).toContain('BACKUP_FAILED');
    expect(accountHealth(id, opts).backup).toMatchObject({ ageMs: 3600000, independentlyVerified: false });
    db.prepare('INSERT INTO recovery_health VALUES(?,?,?,?,?,?)').run(id, 'restore', now, 'reported-success', now - 31 * 24 * 3600000, 'b'.repeat(64));
    expect(codes(id)).toContain('RESTORE_STALE');
    db.prepare('UPDATE recovery_health SET last_success_at=? WHERE account_id=? AND kind=\'restore\'').run(now, id);
    expect(accountHealth(id, opts).restore).toMatchObject({ state: 'reported-success', independentlyVerified: false });
    expect(codes(id)).toContain('RESTORE_UNVERIFIED');
  });

  it('enforces account and capability scope before disk sampling and makes no provider calls or writes', async () => {
    const id = imap(); const peer = imap('failed'); const db = getDatabase();
    const token = issueAccessGrant({ label: 'health', accountIds: [id], capabilities: ['read'] }).token;
    const fetch = vi.fn(() => { throw new Error(canary); }); vi.stubGlobal('fetch', fetch);
    const sampleDisk = vi.fn(disk);
    await expect(withAccessToken(token, () => accountHealth(peer, { sampleDisk }))).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(sampleDisk).not.toHaveBeenCalled();
    const changes = db.prepare('SELECT total_changes() count').get();
    const result = await withAccessToken(token, () => mailHealthTool.handler({ accountId: id }));
    expect(JSON.parse(result.content[0].text)).toMatchObject({ accountId: id, coverage: { folders: { failed: 0 } } });
    expect(db.prepare('SELECT total_changes() count').get()).toEqual(changes);
    expect(JSON.stringify(result)).not.toContain(canary); expect(fetch).not.toHaveBeenCalled();
    const write = issueAccessGrant({ label: 'write-only', accountIds: [id], capabilities: ['write'] }).token;
    await expect(withAccessToken(write, () => withAccount(id, () => accountHealth(id)))).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('doctor and status read a live WAL archive without migrating or changing logical data', async () => {
    const id = imap(); const token = issueAccessGrant({ label: 'cli-health', accountIds: [id], capabilities: ['read'] }).token;
    const db = getDatabase(); const version = db.pragma('data_version', { simple: true });
    const schema = db.prepare('SELECT * FROM migrations').all();
    for (const command of ['doctor', 'status']) {
      const result = await cli(id, token, command);
      expect(result.code).toBe(2); expect(JSON.parse(result.stdout)).toMatchObject({ accountId: id, coverage: { state: 'complete' } });
      expect(result.stdout + result.stderr).not.toContain(canary);
    }
    expect(db.pragma('data_version', { simple: true })).toBe(version);
    expect(db.prepare('SELECT * FROM migrations').all()).toEqual(schema);
    const absent = join(root, 'missing', 'mail.db'); expect((await cli(id, token, 'doctor', absent)).code).toBe(1);
    expect(existsSync(join(root, 'missing'))).toBe(false);
    expect((await cli(id + 10000, token)).code).toBe(1);
  }, 30000);

  it('readonly connections reject writes and unsafe archives without repairing permissions', async () => {
    closeDatabase(); initReadonlyDatabase();
    expect(getDatabase().readonly).toBe(true);
    expect(() => getDatabase().exec('CREATE TABLE forbidden(value)')).toThrow();
    const id = (getDatabase().prepare('SELECT id FROM accounts LIMIT 1').get() as { id: number }).id;
    expect(() => accountHealth(id, opts)).not.toThrow();
    closeDatabase(); chmodSync(dbPath, 0o644);
    expect(() => initReadonlyDatabase()).toThrow('Existing private archive unavailable');
    chmodSync(dbPath, 0o600); await initDatabase();
  });
});
