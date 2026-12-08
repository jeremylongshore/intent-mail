import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';

const root = mkdtempSync(join(tmpdir(), 'intentmail-retention-'));
const mask = process.umask(); process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const { initDatabase, getDatabase, closeDatabase } = await import('./database.js');
const { runMigrations } = await import('./migrations.js');
const { createAccount, deleteAccount } = await import('./services/account-storage.js');
const { readArchiveRetention, disconnectArchiveAccount, resumeArchiveCollection } = await import('./services/archive-retention.js');
const { captureOriginal, captureArchivePart, readOriginal, readArchivePart, commitSourceArchive } = await import('./services/source-archive.js');
const { upsertEmail, getEmailById } = await import('./services/email-storage.js');
const { issueAccessGrant, withAccessToken, withAccount } = await import('../security/access.js');
const { writeAccessTokenFile } = await import('../security/credential-file.js');
const { requireIngestionPolicy } = await import('../security/content-policy.js');
const { requireConsent } = await import('../security/oauth-consent.js');
const { guardProviderRequest } = await import('../security/provider-policy.js');
const { runAccountSync, runAccountMaintenance, assertSyncLease } = await import('../sync/account-lease.js');
const { accountHealth } = await import('../sync/health.js');
const { withIdleSlot, acquireIdleLease } = await import('../sync/idle-lease.js');
const { approveFixtureAccount } = await import('../../tests/helpers/account-permissions.js');
const { EmailProvider, defaultBackend } = await import('../types/account.js');
let serial = 0;
function fixture(provider = EmailProvider.IMAP) {
  const accountId = createAccount({ provider: EmailProvider.IMAP, email: `retained-${++serial}@example.invalid` }).id;
  if (provider !== EmailProvider.IMAP) getDatabase().prepare('UPDATE accounts SET provider=?,backend=? WHERE id=?')
    .run(provider, defaultBackend(provider), accountId);
  approveFixtureAccount(accountId);
  const owner = issueAccessGrant({ label: 'retention fixture', accountIds: [accountId], capabilities: ['read', 'manage-accounts', 'sync'] }).token;
  return { accountId, owner };
}
beforeAll(async () => { await initDatabase(); runMigrations(); });
afterAll(() => { closeDatabase(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });

describe('archive retention independent of collection', () => {
  it('defaults to indefinite retention and requires account-management authority for disconnect', async () => {
    const a = fixture(); const b = fixture();
    const reader = issueAccessGrant({ label: 'reader', accountIds: [a.accountId] }).token;
    await withAccessToken(reader, () => {
      expect(readArchiveRetention(a.accountId)).toMatchObject({ mode: 'retain-until-purge', disconnectedAt: null });
      expect(() => disconnectArchiveAccount(a.accountId)).toThrow('Access denied');
      expect(() => readArchiveRetention(b.accountId)).toThrow('Access denied');
    });
    await withAccessToken(a.owner, () => expect(() => disconnectArchiveAccount(b.accountId)).toThrow('Access denied'));
    expect(readArchiveRetention(a.accountId).disconnectedAt).toBeNull();
    disconnectArchiveAccount(b.accountId);
    await withAccessToken(a.owner, async () => {
      expect(() => requireConsent(b.accountId)).toThrow('Access denied');
      await expect(runAccountSync(b.accountId, async () => undefined)).rejects.toThrow('Access denied');
    });
  });

  it('legacy account removal retains searchable mail, original bytes, attachments and local account access', async () => {
    const a = fixture(); const key = { accountId: a.accountId, folderId: 'INBOX', epoch: '1', remoteId: 'retained' };
    const sourceId = await captureOriginal(key, [Buffer.from('original bytes')]);
    await captureArchivePart(a.accountId, sourceId, 'part', [Buffer.from('attachment bytes')]);
    const email = upsertEmail({ accountId: a.accountId, providerMessageId: key.remoteId, from: { address: 'sender@example.invalid' }, to: [],
      subject: 'retentioncanary', bodyText: 'body retained', date: '2026-12-08' });
    getDatabase().transaction(() => commitSourceArchive(a.accountId, sourceId, email.id)).immediate();
    await withAccessToken(a.owner, () => withAccount(a.accountId, () => {
      deleteAccount(a.accountId);
      expect(getEmailById(email.id)?.bodyText).toBe('body retained');
      expect(readOriginal(a.accountId, sourceId).toString()).toBe('original bytes');
      expect(readArchivePart(a.accountId, sourceId, 'part').toString()).toBe('attachment bytes');
      expect(() => requireIngestionPolicy(a.accountId)).toThrow();
    }));
    expect(getDatabase().prepare("SELECT rowid FROM emails_fts WHERE emails_fts MATCH 'retentioncanary'").all()).toEqual([{ rowid: email.id }]);
    expect(getDatabase().prepare('SELECT is_active FROM accounts WHERE id=?').get(a.accountId)).toEqual({ is_active: 1 });
  });

  it('clears local OAuth credentials and expires pending exchanges without provider requests', async () => {
    const a = fixture(EmailProvider.GMAIL); const db = getDatabase(); const network = vi.fn();
    vi.stubGlobal('fetch', network);
    try {
      db.prepare('UPDATE accounts SET access_token=?,refresh_token=?,token_expires_at=?,push_enabled=1 WHERE id=?')
        .run('synthetic-access', 'synthetic-refresh', '2099-01-01', a.accountId);
      for (const status of ['pending', 'exchanging']) db.prepare(`INSERT INTO oauth_sessions
        (id,state_hash,principal,provider,profile,redirect_uri,verifier,account_id,status,expires_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(status, status, 'fixture', 'gmail', 'archive', 'http://127.0.0.1', 'synthetic-verifier', a.accountId, status, Date.now() + 60000);
      await withAccessToken(a.owner, () => {
        disconnectArchiveAccount(a.accountId);
        expect(() => requireConsent(a.accountId)).toThrow();
        expect(() => guardProviderRequest('gmail', 'https://gmail.googleapis.com/gmail/v1/users/me/messages')).toThrow();
      });
      expect(db.prepare('SELECT access_token,refresh_token,token_expires_at,push_enabled FROM accounts WHERE id=?').get(a.accountId))
        .toEqual({ access_token: null, refresh_token: null, token_expires_at: null, push_enabled: 0 });
      expect(db.prepare('SELECT status,verifier FROM oauth_sessions WHERE account_id=?').all(a.accountId))
        .toEqual([{ status: 'expired', verifier: null }, { status: 'expired', verifier: null }]);
      expect(network).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('is idempotent without changing tokens, source cursors or fencing epochs again', () => {
    const a = fixture(); const first = disconnectArchiveAccount(a.accountId);
    const before = getDatabase().prepare('SELECT * FROM accounts WHERE id=?').get(a.accountId);
    expect(disconnectArchiveAccount(a.accountId)).toEqual(first);
    expect(getDatabase().prepare('SELECT * FROM accounts WHERE id=?').get(a.accountId)).toEqual(before);
  });

  it('disconnects renewed credentials again without losing the first disconnect receipt', () => {
    const a = fixture(EmailProvider.GMAIL); const first = disconnectArchiveAccount(a.accountId);
    approveFixtureAccount(a.accountId);
    getDatabase().prepare('UPDATE accounts SET access_token=?,refresh_token=? WHERE id=?').run('renewed-synthetic', 'renewed-refresh', a.accountId);
    expect(disconnectArchiveAccount(a.accountId)).toEqual(first);
    expect(getDatabase().prepare('SELECT access_token,refresh_token FROM accounts WHERE id=?').get(a.accountId)).toEqual({ access_token: null, refresh_token: null });
    expect(() => requireConsent(a.accountId)).toThrow();
  });

  it('reports intentional disconnection without claiming missing credentials are an unexpected failure', () => {
    const a = fixture(EmailProvider.OUTLOOK); disconnectArchiveAccount(a.accountId);
    const health = accountHealth(a.accountId);
    expect(health.auth.state).toBe('disconnected');
    expect(health.retention).toMatchObject({ mode: 'retain-until-purge', localArchiveRetained: true });
    expect(health.diagnostics.some(d => d.code === 'COLLECTION_DISCONNECTED')).toBe(true);
    expect(health.diagnostics.some(d => d.code === 'CREDENTIALS_MISSING')).toBe(false);
  });

  it('fences an active collector before its late page commit and denies later provider turns', async () => {
    const a = fixture(); let lateCommit = false;
    await expect(runAccountSync(a.accountId, async () => {
      disconnectArchiveAccount(a.accountId);
      await Promise.resolve(); assertSyncLease(a.accountId); lateCommit = true;
    })).rejects.toMatchObject({ code: 'SYNC_LEASE_LOST' });
    expect(lateCommit).toBe(false);
    const effect = vi.fn(async () => undefined);
    await expect(runAccountSync(a.accountId, effect)).rejects.toMatchObject({ code: 'SYNC_SCOPE_UNAVAILABLE' });
    expect(effect).not.toHaveBeenCalled();
    // Local indexing remains possible while the provider is disconnected.
    expect(await runAccountMaintenance(a.accountId, async () => 'local')).toBe('local');
  });

  it('requires fresh OAuth consent before explicit resumption and keeps archive permission separate', () => {
    const a = fixture(EmailProvider.OUTLOOK); disconnectArchiveAccount(a.accountId);
    expect(() => resumeArchiveCollection(a.accountId)).toThrow('Renew provider consent');
    approveFixtureAccount(a.accountId);
    expect(() => resumeArchiveCollection(a.accountId)).toThrow('Renew provider consent');
    getDatabase().prepare('UPDATE accounts SET access_token=?,refresh_token=? WHERE id=?').run('new-synthetic', 'new-refresh', a.accountId);
    expect(resumeArchiveCollection(a.accountId).disconnectedAt).toBeNull();
    expect(() => requireIngestionPolicy(a.accountId)).not.toThrow();
  });

  it('revokes a held IDLE slot and cancels its watcher by the next heartbeat', async () => {
    const a = fixture(); vi.useFakeTimers(); let watched: AbortSignal | undefined;
    const parent = new AbortController();
    const work = withIdleSlot(a.accountId, parent.signal, signal => new Promise<void>(resolve => {
      watched = signal; signal.addEventListener('abort', () => resolve(), { once: true });
    }));
    try {
      expect(watched?.aborted).toBe(false); disconnectArchiveAccount(a.accountId);
      expect(getDatabase().prepare('SELECT 1 FROM sync_idle_leases WHERE account_id=?').get(a.accountId)).toBeUndefined();
      expect(acquireIdleLease(a.accountId)).toBeNull();
      await vi.advanceTimersByTimeAsync(10000); await work;
      expect(watched?.aborted).toBe(true);
    } finally { parent.abort(); await work; vi.useRealTimers(); }
  });

  it('requires an IMAP profile before resuming and does not erase its secret reference on disconnect', () => {
    const a = fixture(); disconnectArchiveAccount(a.accountId);
    expect(() => resumeArchiveCollection(a.accountId)).toThrow('Configure the IMAP profile');
    const connection = JSON.stringify({ host: 'mail.example.invalid', secret: { file: '/synthetic/reference' } });
    getDatabase().prepare('INSERT INTO imap_profiles(account_id,connection_json,options_json) VALUES(?,?,?)').run(a.accountId, connection, '{}');
    expect(resumeArchiveCollection(a.accountId).disconnectedAt).toBeNull(); disconnectArchiveAccount(a.accountId);
    expect(getDatabase().prepare('SELECT connection_json FROM imap_profiles WHERE account_id=?').get(a.accountId)).toEqual({ connection_json: connection });
  });

  it('persists disconnect through the real CLI and reads the retained state in a new process', async () => {
    const a = fixture(); const file = join(root, 'retention-credential'); writeAccessTokenFile(file, a.owner);
    async function cli(command: string) {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', 'archive', command, String(a.accountId)], {
        env: { ...process.env, INTENTMAIL_ACCESS_TOKEN_FILE: file }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = ''; let errors = ''; child.stdout.on('data', b => { output += b; }); child.stderr.on('data', b => { errors += b; });
      const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
      try {
        const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
        expect(code, errors).toBe(0); return JSON.parse(output);
      } finally { clearTimeout(timer); }
    }
    const disconnected = await cli('disconnect'); expect(disconnected.disconnectedAt).toBeTypeOf('number');
    expect(await cli('retention')).toEqual(disconnected);
  }, 35000);
});
