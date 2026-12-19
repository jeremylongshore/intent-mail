import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAnalyticsSandbox } from '../analytics/sandbox.js';

const root = mkdtempSync(join(tmpdir(), 'intentmail-scope-'));
const oldMask = process.umask();
const previousProbe = process.env.INTENTMAIL_AUTH_SQL_PROBE;
process.env.INTENTMAIL_AUTH_SQL_PROBE = 'synthetic-environment-sentinel';
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const { initDatabase, getDatabase, closeDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { issueAccessGrant, withAccessToken, withAccount, revokeAccessGrant } = await import('./access.js');
const { getEmailById, searchEmails, searchEmailsWithGmailQuery, getEmailsByThreadId, getThreadSize, updateEmailFlags } = await import('../storage/services/email-storage.js');
const { listAccounts, listAccountsWithStats, getAccountById } = await import('../storage/services/account-storage.js');
const { getAttachmentById, getAttachmentsByEmailId } = await import('../storage/services/attachment-storage.js');
const { getAttachmentStats, getPendingAttachments, findDuplicates, getAttachmentContent } = await import('../storage/services/attachment-liberation.js');
const { getCacheStats } = await import('../storage/services/attachment-cache.js');
const { getAllRules, getRuleById, getRulesByTrigger } = await import('../storage/services/rule-storage.js');
const { countAuditLogEntries, getRecentAuditLogEntries, getAuditLogStats, getAuditLogEntryById, getRollbackableEntries } = await import('../storage/services/audit-log.js');
const { stageForDeletion, unstageEmails, commitDeletions, listStagedEmails, getDeletionLog } = await import('../storage/services/deletion-staging.js');
const { initSyncMetricsTable, getRecentSyncErrors } = await import('../storage/services/sync-metrics.js');
const { queryAccountAnalytics } = await import('../analytics/scoped-query.js');
const { syncAllEmails, getSyncStatus } = await import('../analytics/sync-to-duckdb.js');
const { getTopSenders, getStorageSummary, getUnreadSummary } = await import('../analytics/queries.js');
const { exportEmailsToParquet } = await import('../analytics/parquet-export.js');
const { closeDuckDB, queryDuckDB } = await import('../analytics/duckdb.js');

let readToken: string;
let multiAccountToken: string;
let writeToken: string;
beforeAll(async () => {
  await initDatabase(); runMigrations(); initSyncMetricsTable();
  const db = getDatabase();
  db.exec(`INSERT INTO accounts (id, provider, backend, email) VALUES
    (1, 'imap', 'imap', 'allowed@example.invalid'), (2, 'imap', 'imap', 'forbidden@example.invalid');
    INSERT INTO emails (id, account_id, provider_message_id, thread_id, from_address, to_addresses, subject, body_text, date) VALUES
    (11, 1, 'a-one', 'shared-thread', 'alpha@example.invalid', '[]', 'allowed one', 'shared search', '2026-01-01'),
    (12, 1, 'a-two', 'shared-thread', 'alpha@example.invalid', '[]', 'allowed two', 'shared search', '2026-01-02'),
    (21, 2, 'b-one', 'shared-thread', 'hidden@example.invalid', '[]', 'forbidden secret', 'shared search', '2026-12-01');
    INSERT INTO attachments (id, email_id, filename, mime_type, size_bytes, content_hash) VALUES
    (111, 11, 'allowed-one.txt', 'text/plain', 3, 'same-hash'),
    (112, 12, 'allowed-two.txt', 'text/plain', 3, 'same-hash'),
    (121, 21, 'forbidden.txt', 'text/plain', 500, 'same-hash');
    INSERT INTO rules (id, account_id, name, trigger, conditions, actions) VALUES
    (31, 1, 'allowed rule', 'manual', '[]', '[]'), (32, 2, 'forbidden rule', 'manual', '[]', '[]');
    INSERT INTO audit_log (id, rule_id, email_id, execution_result, state_before, state_after, executed_at) VALUES
    (41, 31, 11, '{}', '{}', '{}', '2026-01-01'), (42, 32, 21, '{}', '{}', '{}', '2026-12-01'),
    (43, 32, 11, '{}', '{}', '{}', '2026-12-02');
    INSERT INTO sync_metrics (account_id, provider, sync_type, duration_ms, success, error_message, synced_at) VALUES
    (1, 'gmail', 'delta', 1, 0, 'allowed failure', '2026-01-01'), (2, 'gmail', 'delta', 1, 0, 'forbidden failure', '2026-12-01');`);
  readToken = issueAccessGrant({ label: 'reader', accountIds: [1] }).token;
  multiAccountToken = issueAccessGrant({ label: 'multi-account reader', accountIds: [1, 2] }).token;
  writeToken = issueAccessGrant({ label: 'writer', accountIds: [1], capabilities: ['read', 'write', 'export'] }).token;
});
afterAll(async () => {
  await closeDuckDB(); closeDatabase(); process.umask(oldMask); rmSync(root, { recursive: true, force: true });
  if (previousProbe === undefined) delete process.env.INTENTMAIL_AUTH_SQL_PROBE;
  else process.env.INTENTMAIL_AUTH_SQL_PROBE = previousProbe;
});
const scoped = <T>(fn: () => T | Promise<T>, token = readToken) => withAccessToken(token, () => withAccount(1, fn));

describe('account scope before data retrieval', () => {
  it('filters discovery, counts, FTS, Gmail syntax and limits before returning any rows', async () => scoped(() => {
    expect(listAccounts().map(a => a.id)).toEqual([1]);
    expect(listAccountsWithStats()).toMatchObject([{ id: 1, emailCount: 2 }]);
    expect(() => getAccountById(2)).toThrow('Access denied');
    const page = searchEmails({ query: 'shared', limit: 1, offset: 0 });
    expect(page.total).toBe(2); expect(page.items.map(e => e.id)).toEqual([12]); expect(page.hasMore).toBe(true);
    expect(searchEmails({ query: 'shared', limit: 1, offset: 1 }).items.map(e => e.id)).toEqual([11]);
    const parsed = searchEmailsWithGmailQuery({ gmailQuery: 'from:alpha@example.invalid OR from:hidden@example.invalid', limit: 10, offset: 0 });
    expect(parsed.total).toBe(2); expect(parsed.items.every(e => e.accountId === 1)).toBe(true);
    expect(() => searchEmails({ accountId: 2, limit: 1, offset: 0 })).toThrow('Access denied');
  }));

  it('does not merge identically named threads or expose forbidden resource IDs', async () => scoped(() => {
    expect(getEmailsByThreadId('shared-thread').map(e => e.id)).toEqual([11, 12]);
    expect(getThreadSize('shared-thread')).toBe(2);
    expect(getEmailById(11)?.subject).toBe('allowed one');
    for (const id of [21, 999]) expect(() => getEmailById(id)).toThrow('Access denied');
    expect(() => getAttachmentById(121)).toThrow('Access denied');
    expect(() => getAttachmentsByEmailId(21)).toThrow('Access denied');
    expect(() => getAttachmentContent(121)).toThrow('Access denied');
    expect(getAttachmentsByEmailId(11).map(a => a.id)).toEqual([111]);
  }));
  it('requires account selection before retrieving a colliding thread under a multi-account grant', async () => {
    await expect(withAccessToken(multiAccountToken, () => getEmailsByThreadId('shared-thread')))
      .rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await withAccessToken(multiAccountToken, () => withAccount(1, () => {
      expect(getEmailsByThreadId('shared-thread', 1).map(e => e.id)).toEqual([11, 12]);
      expect(getThreadSize('shared-thread', 1)).toBe(2);
    }));
    await withAccessToken(multiAccountToken, () => withAccount(2, () => {
      expect(getEmailsByThreadId('shared-thread', 2).map(e => e.id)).toEqual([21]);
      expect(getThreadSize('shared-thread', 2)).toBe(1);
    }));
  });
  it('keeps discovery inside narrowed scopes and excludes disabled accounts', async () => {
    const { token } = issueAccessGrant({ label: 'discovery', accountIds: [1, 2] });
    await withAccessToken(token, async () => {
      expect(listAccounts().map(a => a.id)).toEqual([1, 2]);
      await withAccount(1, () => expect(listAccounts().map(a => a.id)).toEqual([1]));
      getDatabase().exec('UPDATE accounts SET is_active = 0 WHERE id = 2');
      try { expect(listAccounts(false).map(a => a.id)).toEqual([1]); }
      finally { getDatabase().exec('UPDATE accounts SET is_active = 1 WHERE id = 2'); }
    });
  });

  it('scopes duplicate expansion and attachment totals even when another account has the same hash', async () => scoped(() => {
    expect(getAttachmentStats()).toMatchObject({ totalAttachments: 2 });
    expect(getPendingAttachments(undefined, 1)).toHaveLength(1);
    const duplicates = findDuplicates();
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0].attachments.map(a => a.id)).toEqual([111, 112]);
    expect(JSON.stringify(duplicates)).not.toContain('forbidden');
  }));

  it('scopes rule/audit/error counts, top lists and rollback candidates before limit', async () => scoped(() => {
    expect(getAllRules().map(r => r.id)).toEqual([31]);
    expect(getRulesByTrigger('manual').map(r => r.id)).toEqual([31]);
    expect(() => getRuleById(32)).toThrow('Access denied');
    expect(getRecentAuditLogEntries(1).map(a => a.id)).toEqual([41]);
    expect(countAuditLogEntries()).toBe(1);
    expect(getAuditLogStats()).toMatchObject({ totalEntries: 1, entriesByRule: [{ ruleId: 31, count: 1 }] });
    expect(getRollbackableEntries().map(a => a.id)).toEqual([41]);
    for (const id of [42, 43, 999]) expect(() => getAuditLogEntryById(id)).toThrow('Access denied');
    expect(getRecentSyncErrors(1).map(e => e.errorMessage)).toEqual(['allowed failure']);
  }));

  it('reports only authorized live cache files and rejects read-only storage mutations', async () => scoped(async () => {
    const allowed = join(root, 'allowed-cache'); const forbidden = join(root, 'forbidden-cache');
    writeFileSync(allowed, 'abc', { mode: 0o600 }); writeFileSync(forbidden, 'hidden-value', { mode: 0o600 });
    getDatabase().prepare('UPDATE attachments SET local_path = ? WHERE id = 111').run(allowed);
    getDatabase().prepare('UPDATE attachments SET local_path = ? WHERE id = 121').run(forbidden);
    expect(await getCacheStats()).toMatchObject({ totalFiles: 1, totalSizeBytes: 3 });
    expect(() => updateEmailFlags(11, [])).toThrow('Access denied');
    expect(() => stageForDeletion([11])).toThrow('Access denied');
    await expect(exportEmailsToParquet()).rejects.toThrow('Access denied');
  }));

  it('rejects an entire mixed-account deletion batch before changing any message', async () => scoped(() => {
    for (const fn of [stageForDeletion, unstageEmails, commitDeletions]) expect(() => fn([11, 21])).toThrow('Access denied');
    expect(getDatabase().prepare('SELECT deletion_staged_at FROM emails WHERE id = 11').get()).toEqual({ deletion_staged_at: null });
    expect(stageForDeletion([11]).staged).toBe(1);
    expect(listStagedEmails().total).toBe(1);
    expect(getDeletionLog().total).toBe(1);
    expect(unstageEmails([11]).unstaged).toBe(1);
  }, writeToken));

  it('scopes shared analytics sync/counts/queries and exports only the selected account', async () => {
    (await import('../../tests/helpers/account-permissions.js')).approveFixtureAccount(1);
    await syncAllEmails();
    await scoped(async () => {
      expect(await getSyncStatus()).toMatchObject({ sqliteEmails: 2, duckdbEmails: 2, sqliteAttachments: 2, duckdbAttachments: 2 });
      expect((await getTopSenders()).map(s => s.fromAddress)).toEqual(['alpha@example.invalid']);
      expect(await getStorageSummary()).toMatchObject({ totalEmails: 2, totalAttachments: 2 });
      expect(await getUnreadSummary()).toMatchObject({ totalUnread: 2 });
      const output = await exportEmailsToParquet(join(root, 'allowed.parquet'));
      expect(output).toMatchObject({ success: true, rowCount: 2 });
      const rows = await queryDuckDB(`SELECT DISTINCT account_id FROM read_parquet(?)`, [output.filePath]);
      expect(rows).toEqual([{ account_id: 1 }]);
    }, writeToken);
  });
});

describe('isolated analytics SQL', () => {
  it('requires authentication and a selected account before any engine work', async () => {
    await expect(queryAccountAnalytics('SELECT 1')).rejects.toThrow('Access denied');
    const multi = issueAccessGrant({ label: 'multi', accountIds: [1, 2] });
    await expect(withAccessToken(multi.token, () => queryAccountAnalytics('SELECT 1'))).rejects.toThrow('Access denied');
  });
  it('loads only authorized metadata and supports aggregates and CTEs', async () => scoped(async () => {
    const rows = await queryAccountAnalytics('WITH x AS (SELECT account_id, subject FROM emails_analytics) SELECT * FROM x ORDER BY subject', 1);
    expect(rows).toEqual([{ account_id: 1, subject: 'allowed one' }]);
    expect(await queryAccountAnalytics('SELECT count(*) AS n FROM attachments_analytics')).toEqual([{ n: '2' }]);
    expect(await queryAccountAnalytics('SELECT * FROM emails_analytics WHERE account_id = 2')).toEqual([]);
    await expect(queryAccountAnalytics('SELECT * FROM access_grants')).rejects.toThrow();
    await expect(queryAccountAnalytics('SELECT body_text FROM emails_analytics')).rejects.toThrow();
  }), 20_000);
  it('blocks files, network, extensions, multiple statements and mutation statements', async () => scoped(async () => {
    const path = join(root, 'forbidden-text'); writeFileSync(path, 'must-not-leak', { mode: 0o600 });
    for (const sql of [
      `SELECT * FROM read_text('${path}')`, `SELECT * FROM read_blob('${path}')`,
      "SELECT * FROM read_csv('https://example.invalid/private.csv')", 'INSTALL httpfs', 'LOAD httpfs',
      'SELECT 1; SELECT 2', 'DELETE FROM emails_analytics', 'SET enable_external_access = true',
      "SELECT getenv('INTENTMAIL_AUTH_SQL_PROBE')",
    ]) await expect(queryAccountAnalytics(sql)).rejects.toThrow();
    expect(await queryAccountAnalytics('SELECT count(*) AS n FROM emails_analytics')).toEqual([{ n: '2' }]);
  }), 30_000);
  it('makes no outbound requests in a private fixture namespace and applies actual engine file restrictions', async () => scoped(async () => {
    const fixture = fileURLToPath(new URL('../../tests/helpers/analytics-network.mjs', import.meta.url));
    const result = JSON.parse(await runAnalyticsSandbox('{}', fixture));
    expect(result).toEqual({ positiveControl: 1, connectionsAfterQueries: 1, rejected: 20, fileDenied: true });
  }), 30_000);
  it('bounds output size and interrupts expensive queries without poisoning later requests', async () => scoped(async () => {
    await expect(queryAccountAnalytics("SELECT repeat('x', 2097153) AS huge")).rejects.toThrow('result budget');
    await expect(queryAccountAnalytics('SELECT sum(a.i * b.i) FROM range(100000000) a(i), range(100000000) b(i)')).rejects.toThrow(/out of memory/i);
    await expect(queryAccountAnalytics('SELECT sum(sin(i)) FROM range(1000000000000) t(i)')).rejects.toThrow(/interrupt|timed out/i);
    expect(await queryAccountAnalytics('SELECT 7 AS healthy')).toEqual([{ healthy: 7 }]);
  }), 20_000);
  it('enforces bounded inputs and rechecks revoked tokens', async () => scoped(async () => {
    for (const [sql, limit] of [['SELECT 1', 1001], ['x'.repeat(20_001), 1], ['', 1]] as const) await expect(queryAccountAnalytics(sql, limit)).rejects.toThrow('Invalid analytics query');
    const grant = issueAccessGrant({ label: 'revoked', accountIds: [1] });
    revokeAccessGrant(grant.grant.id);
    await expect(withAccessToken(grant.token, () => queryAccountAnalytics('SELECT 1'))).rejects.toThrow('Access denied');
  }));
  it('withholds a completed worker result after revocation and bounds concurrent workers', async () => {
    const grant = issueAccessGrant({ label: 'revoked during native work', accountIds: [1] });
    const pending = withAccessToken(grant.token, () => withAccount(1, () => queryAccountAnalytics('SELECT subject FROM emails_analytics')));
    revokeAccessGrant(grant.grant.id);
    await expect(pending).rejects.toThrow('Access denied');
    await scoped(async () => {
      const first = queryAccountAnalytics('SELECT 1 AS n');
      const second = queryAccountAnalytics('SELECT 2 AS n');
      await expect(queryAccountAnalytics('SELECT 3')).rejects.toThrow('capacity');
      expect(await Promise.all([first, second])).toEqual([[{ n: 1 }], [{ n: 2 }]]);
      expect(await queryAccountAnalytics('SELECT 4 AS n')).toEqual([{ n: 4 }]);
    });
  }, 15_000); // Four sandbox process launches; each retains its production query deadline.
});
