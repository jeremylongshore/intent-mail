import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';

const root = mkdtempSync(join(tmpdir(), 'intentmail-quarantine-'));
const mask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const { initDatabase, closeDatabase, getDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { createAccount } = await import('../storage/services/account-storage.js');
const { EmailProvider } = await import('../types/account.js');
const { upsertFolder, commitFolderPage, getFolderCursor } = await import('../storage/services/folder-state.js');
const { readSyncItem, resolveSyncItem, resolveRetiredSyncItems, listSyncFailures, retrySyncItem, pendingSyncRetries } = await import('./quarantine.js');
const { runAccountSync, acquireSyncLease, releaseSyncLease } = await import('./account-lease.js');
const { issueAccessGrant, withAccessToken, withAccount, revokeAccessGrant } = await import('../security/access.js');
const { mailSyncFailuresTool } = await import('../mcp/tools/mail-sync-failures.js');
const { mailSyncRetryTool } = await import('../mcp/tools/mail-sync-retry.js');
const { canDiscoverTool } = await import('../security/tool-policy.js');
const { writeAccessTokenFile } = await import('../security/credential-file.js');
let sequence = 0;
function fixture(epoch = '1') {
  const accountId = createAccount({ provider: EmailProvider.IMAP, email: `fixture-${++sequence}@example.invalid` }).id;
  upsertFolder({ accountId, folderId: 'INBOX', displayName: 'Inbox', selected: true });
  return { accountId, folderId: 'INBOX', epoch, remoteId: '1' };
}
const failure = () => Promise.reject(new Error('CANARY provider text and private body'));
const reason = () => 'INCOMPLETE_MESSAGE';
beforeAll(async () => { await initDatabase(); runMigrations(); });
afterAll(() => { closeDatabase(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });

describe('durable failed-message quarantine', () => {
  it('survives restart, blocks refetch, counts explicit failed retries, and resolves only with a durable page', async () => {
    const item = fixture();
    await expect(runAccountSync(item.accountId, () => readSyncItem(item, failure, reason))).rejects.toThrow('CANARY');
    const first = listSyncFailures(item.accountId).items[0];
    expect(JSON.stringify(first)).not.toContain('CANARY');
    expect(first).toMatchObject({ ...item, status: 'blocked', attempts: 1, reason: 'INCOMPLETE_MESSAGE' });
    closeDatabase(); await initDatabase();
    const read = vi.fn(async () => 'repaired');
    await expect(readSyncItem(item, read, reason)).rejects.toMatchObject({ code: 'SYNC_ITEM_QUARANTINED' });
    expect(read).not.toHaveBeenCalled();
    retrySyncItem(item.accountId, first.id);
    await expect(readSyncItem(item, failure, reason)).rejects.toThrow('CANARY');
    expect(listSyncFailures(item.accountId).items[0]).toMatchObject({ id: first.id, attempts: 2, status: 'blocked' });
    retrySyncItem(item.accountId, first.id);
    expect(await readSyncItem(item, read, reason)).toBe('repaired');
    expect(() => resolveSyncItem(item, 'stored')).toThrow('transaction');
    expect(() => commitFolderPage(item.accountId, item.folderId, 0, { kind: 'imap', uidValidity: '1', lastUid: 1 }, () => {
      resolveSyncItem(item, 'stored'); throw new Error('disk failure');
    })).toThrow('disk failure');
    expect(getFolderCursor(item.accountId, item.folderId)).toBeNull();
    expect(listSyncFailures(item.accountId).items[0].status).toBe('retry');
    commitFolderPage(item.accountId, item.folderId, 0, { kind: 'imap', uidValidity: '1', lastUid: 1 }, () => resolveSyncItem(item, 'stored'));
    expect(listSyncFailures(item.accountId).items).toEqual([]);
    expect(retrySyncItem(item.accountId, first.id)).toMatchObject({ status: 'resolved', resolution: 'stored' });
    expect(listSyncFailures(item.accountId, { includeResolved: true }).items[0].resolvedAt).toEqual(expect.any(Number));
  });

  it('keeps epochs distinct and pages without losing any failure identity', async () => {
    const item = fixture();
    for (const epoch of ['1', '2', '3']) await expect(readSyncItem({ ...item, epoch }, failure, reason)).rejects.toThrow();
    const first = listSyncFailures(item.accountId, { limit: 2 });
    expect(first.items).toHaveLength(2);
    const second = listSyncFailures(item.accountId, { limit: 2, afterId: first.nextAfterId! });
    expect(second.items).toHaveLength(1); expect(second.nextAfterId).toBeNull();
    expect(new Set([...first.items, ...second.items].map(r => r.epoch)).size).toBe(3);
    expect(() => listSyncFailures(item.accountId, { limit: 501 })).toThrow();
    expect(() => listSyncFailures(item.accountId, { afterId: -1 })).toThrow();
    retrySyncItem(item.accountId, second.items[0].id);
    expect(pendingSyncRetries(item.accountId, item.folderId, '1', 10)).toHaveLength(0);
    expect(pendingSyncRetries(item.accountId, item.folderId, undefined, 10)).toHaveLength(1);
  });

  it('retains blocked failures when scope retires until an explicit retry acknowledges the superseded source', async () => {
    const item = fixture(); await expect(readSyncItem(item, failure, reason)).rejects.toThrow();
    const id = listSyncFailures(item.accountId).items[0].id;
    expect(() => resolveRetiredSyncItems(item.accountId, item.folderId)).toThrow('transaction');
    getDatabase().transaction(() => resolveRetiredSyncItems(item.accountId, item.folderId))();
    expect(listSyncFailures(item.accountId).items[0].status).toBe('blocked');
    retrySyncItem(item.accountId, id);
    getDatabase().transaction(() => resolveRetiredSyncItems(item.accountId, item.folderId))();
    expect(listSyncFailures(item.accountId, { includeResolved: true }).items[0]).toMatchObject({ status: 'resolved', resolution: 'superseded' });
  });

  it('does not quarantine transient failures, arbitrary reason strings, cancellation or revoked access', async () => {
    const item = fixture();
    for (const code of [undefined, 'HTTP_503', 'CANARY']) await expect(readSyncItem(item, failure, () => code)).rejects.toThrow('CANARY');
    expect(listSyncFailures(item.accountId).items).toEqual([]);
    const grant = issueAccessGrant({ label: 'synthetic', accountIds: [item.accountId], capabilities: ['read', 'sync'] });
    await expect(withAccessToken(grant.token, () => withAccount(item.accountId, () => runAccountSync(item.accountId,
      () => readSyncItem(item, async () => { revokeAccessGrant(grant.grant.id); return failure(); }, reason))))).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(listSyncFailures(item.accountId).items).toEqual([]);
    const abort = new AbortController();
    await expect(runAccountSync(item.accountId, () => readSyncItem(item, async () => { abort.abort(); return failure(); }, reason), { signal: abort.signal })).rejects.toThrow();
    expect(listSyncFailures(item.accountId).items).toEqual([]);
  });

  it('enforces account scope and separate read/sync permissions on direct MCP handlers and storage', async () => {
    const item = fixture(); const other = fixture();
    await expect(readSyncItem(item, failure, reason)).rejects.toThrow();
    await expect(readSyncItem(other, failure, reason)).rejects.toThrow();
    const id = listSyncFailures(item.accountId).items[0].id;
    const foreignId = listSyncFailures(other.accountId).items[0].id;
    const reader = issueAccessGrant({ label: 'reader', accountIds: [item.accountId], capabilities: ['read'] });
    const writer = issueAccessGrant({ label: 'collector', accountIds: [item.accountId], capabilities: ['read', 'sync'] });
    await withAccessToken(reader.token, async () => {
      expect(canDiscoverTool('mail_sync_failures')).toBe(true); expect(canDiscoverTool('mail_sync_retry')).toBe(false);
      expect(JSON.parse((await mailSyncFailuresTool.handler({})).content[0].text).items).toHaveLength(1);
      await expect(mailSyncFailuresTool.handler({ accountId: other.accountId })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      await expect(mailSyncRetryTool.handler({ failureId: id })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      await expect(withAccount(item.accountId, () => retrySyncItem(item.accountId, id))).rejects.toThrow('Access denied');
    });
    await withAccessToken(writer.token, async () => {
      for (const failureId of [foreignId, 999999]) await expect(mailSyncRetryTool.handler({ failureId })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      expect(JSON.parse((await mailSyncRetryTool.handler({ failureId: id })).content[0].text)).toMatchObject({ id, status: 'retry' });
    });
    const lease = acquireSyncLease(item.accountId);
    try { expect(() => retrySyncItem(item.accountId, id)).toThrow('cannot start'); }
    finally { releaseSyncLease(lease, Date.now() + 60000); }
    retrySyncItem(item.accountId, id);
    expect((getDatabase().prepare('SELECT next_attempt_at n FROM sync_schedule WHERE account_id=?').get(item.accountId) as { n: number }).n).toBeGreaterThan(Date.now());
  });

  it('exposes private credential scoped list and retry commands through the actual CLI', async () => {
    const item = fixture(); await expect(readSyncItem(item, failure, reason)).rejects.toThrow();
    const id = listSyncFailures(item.accountId).items[0].id;
    const grant = issueAccessGrant({ label: 'cli', accountIds: [item.accountId], capabilities: ['read', 'sync'] });
    const tokenFile = join(root, 'token'); writeAccessTokenFile(tokenFile, grant.token);
    const cli = (args: string[]) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', 'sync', ...args], {
        env: { PATH: process.env.PATH, HOME: root, INTENTMAIL_DB_PATH: join(root, 'mail.db'), INTENTMAIL_ACCESS_TOKEN_FILE: tokenFile },
        stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000,
      });
      let stdout = ''; let stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', reject); child.on('exit', code => resolve({ code, stdout, stderr }));
    });
    const listed = await cli(['failures', String(item.accountId), '--limit', '1']);
    expect(listed.code).toBe(0); expect(JSON.parse(listed.stdout).items[0]).toMatchObject({ id, status: 'blocked' });
    const retried = await cli(['retry', String(item.accountId), String(id)]);
    expect(retried.code).toBe(0); expect(JSON.parse(retried.stdout)).toMatchObject({ id, status: 'retry' });
    const denied = await cli(['retry', String(item.accountId), '999999']); expect(denied.code).not.toBe(0);
    expect([listed, retried, denied].map(r => r.stdout + r.stderr).join('')).not.toContain(grant.token);
  }, 20000);
});
