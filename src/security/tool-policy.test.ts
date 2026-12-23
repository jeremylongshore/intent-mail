import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'intentmail-tool-policy-'));
const oldMask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const { initDatabase, closeDatabase, getDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { issueAccessGrant, revokeAccessGrant, withAccessToken, CAPABILITIES } = await import('./access.js');
const { flagAction, markReadAction, moveAction, archiveAction, stageDeleteAction } = await import('../connectors/email-actions.js');
const { TOOL_POLICIES, canDiscoverTool, secureTool } = await import('./tool-policy.js');
const { allTools } = await import('../mcp/registry.js');
let readToken: string;
let ownerToken: string;
let multiAccountToken: string;
const fetchSpy = vi.fn(() => Promise.reject(new Error('Unexpected network request')));

beforeAll(async () => {
  vi.stubGlobal('fetch', fetchSpy);
  await initDatabase(); runMigrations();
  getDatabase().exec(`INSERT INTO accounts (id, provider, backend, email) VALUES
    (1, 'imap', 'imap', 'allowed@example.invalid'), (2, 'imap', 'imap', 'forbidden@example.invalid');
    INSERT INTO emails (id, account_id, provider_message_id, thread_id, from_address, to_addresses, subject, body_text, date) VALUES
    (11, 1, 'one', 'shared', 'allowed@example.invalid', '[]', 'allowed one', 'allowed body', '2026-01-01'),
    (12, 1, 'two', 'shared', 'allowed@example.invalid', '[]', 'allowed two', 'allowed body', '2026-01-02'),
    (21, 2, 'other', 'shared', 'forbidden@example.invalid', '[]', 'forbidden subject', 'forbidden body', '2026-12-01');
    INSERT INTO rules (id, account_id, name, trigger, conditions, actions) VALUES
    (31, 1, 'allowed rule', 'manual', '[]', '[]'), (32, 2, 'forbidden rule', 'manual', '[]', '[]');
    INSERT INTO audit_log (id, rule_id, email_id, execution_result, state_before) VALUES (41, 32, 21, '{}', '{}');`);
  const { approveFixtureAccount } = await import('../../tests/helpers/account-permissions.js');
  approveFixtureAccount(1); approveFixtureAccount(2);
  readToken = issueAccessGrant({ label: 'read-only MCP', accountIds: [1] }).token;
  ownerToken = issueAccessGrant({ label: 'full scoped fixture', accountIds: [1], capabilities: [...CAPABILITIES] }).token;
  multiAccountToken = issueAccessGrant({ label: 'two-account export fixture', accountIds: [1, 2], capabilities: [...CAPABILITIES] }).token;
});
afterAll(async () => { const { closeDuckDB } = await import('../analytics/duckdb.js'); await closeDuckDB(); closeDatabase(); process.umask(oldMask); vi.unstubAllGlobals(); rmSync(root, { recursive: true, force: true }); });
function tool(name: string) { const result = allTools.find(t => t.definition.name === name); if (!result) throw new Error(name); return result; }
async function call(name: string, args: unknown, token = readToken) { return withAccessToken(token, () => tool(name).handler(args)); }
function body(result: { content: { text: string }[] }) { return JSON.parse(result.content[0].text); }

const readOnlyNames = ['health_check', 'mail_list_accounts', 'mail_parse_query', 'mail_search', 'mail_get_thread',
  'mail_message_group', 'mail_health', 'mail_preview',
  'mail_list_originals', 'mail_get_original', 'mail_list_labels', 'mail_list_attachments', 'mail_get_attachment', 'mail_list_rules', 'mail_get_audit_log',
  'mail_attachment_stats', 'mail_find_duplicates', 'mail_list_staged', 'mail_deletion_log', 'mail_action_receipts', 'mail_analytics_summary',
  'mail_analytics_query', 'mail_watch_status', 'mail_list_folders', 'mail_sync_stats', 'mail_sync_failures', 'mail_sync_schedule'];

describe('every exported MCP handler', () => {
  it('registers every tool file and gives every definition an explicit policy', () => {
    const files = readdirSync(new URL('../mcp/tools/', import.meta.url)).filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    const names = files.map(file => {
      const source = readFileSync(new URL(`../mcp/tools/${file}`, import.meta.url), 'utf8');
      const name = source.match(/definition:\s*\{\s*name: '(\w+)'/)?.[1];
      expect(name).toBeDefined(); return name;
    });
    expect(allTools.map(t => t.definition.name).sort()).toEqual(names.sort());
    expect(Object.keys(TOOL_POLICIES).sort()).toEqual(names.sort());
  });
  for (const entry of allTools) {
    it(`${entry.definition.name} rejects direct unauthenticated calls`, async () => {
      await expect(entry.handler({})).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    });
    if (TOOL_POLICIES[entry.definition.name].account) {
      it(`${entry.definition.name} rejects a forbidden account before validation or effects`, async () => {
        await expect(call(entry.definition.name, { accountId: 2 }, ownerToken)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      });
    }
    if (!readOnlyNames.includes(entry.definition.name)) {
      it(`${entry.definition.name} rejects read-only direct calls`, async () => {
        await expect(call(entry.definition.name, { emailId: 11 }, readToken)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      });
    }
  }
  it('omits mutation, AI and export tools from read-only discovery', async () => {
    await withAccessToken(readToken, () => expect(allTools.filter(t => canDiscoverTool(t.definition.name)).map(t => t.definition.name).sort()).toEqual([...readOnlyNames].sort()));
    expect(() => canDiscoverTool('mail_search')).toThrow('Access denied');
    expect(() => secureTool({ definition: { name: '__proto__', inputSchema: {} }, handler: async () => 'unsafe' })).toThrow('Access denied');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('rejects direct provider-action service calls with a read-only grant before any provider access', async () => {
    for (const operation of [
      () => flagAction(11, true), () => markReadAction(11, true), () => moveAction(11, 'archive'),
      () => archiveAction(11), () => stageDeleteAction(11),
    ]) await expect(withAccessToken(readToken, operation)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('returns only the allowed account, messages, thread members and counts', async () => {
    const accounts = body(await call('mail_list_accounts', {}));
    expect(accounts.totalAccounts).toBe(1); expect(accounts.accounts[0]).toMatchObject({ id: 1, emailCount: 2 });
    const search = body(await call('mail_search', { limit: 1 }));
    expect(search.total).toBe(2); expect(search.emails.map((e: { id: number }) => e.id)).toEqual([12]);
    const thread = body(await call('mail_get_thread', { threadId: 'shared' }));
    expect(JSON.stringify(thread)).toContain('allowed one'); expect(JSON.stringify(thread)).toContain('allowed two');
    expect(JSON.stringify(thread)).not.toContain('forbidden');
  });
  it('preflights forbidden IDs, mixed batches and file exports before side effects', async () => {
    for (const [name, args] of [
      ['mail_action', { emailId: 21, op: 'archive' }], ['mail_delete_rule', { ruleId: 32 }],
      ['mail_rollback', { auditLogId: 41 }], ['mail_draft', { mode: 'quick_reply', emailId: 21 }],
      ['mail_stage_delete', { emailIds: [11, 21] }],
    ] as const) await expect(call(name, args, ownerToken)).rejects.toThrow('Access denied');
    const path = join(root, 'must-not-exist');
    await expect(call('mail_get_attachment', { emailId: 11, attachmentId: 'x', saveToFile: path })).rejects.toThrow('Access denied');
    expect(existsSync(path)).toBe(false);
    expect(getDatabase().prepare('SELECT COUNT(*) AS n FROM emails WHERE deletion_staged_at IS NOT NULL').get()).toEqual({ n: 0 });
    const multi = issueAccessGrant({ label: 'both accounts', accountIds: [1, 2], capabilities: ['read', 'write'] });
    await expect(call('mail_stage_delete', { emailIds: [11, 21] }, multi.token)).rejects.toThrow('Access denied');
    const staged = body(await call('mail_stage_delete', { emailIds: [11, 12], backupMime: false }, ownerToken));
    expect(staged.staged).toBe(2);
    expect(body(await call('mail_unstage', { emailIds: [11, 12] }, ownerToken)).unstaged).toBe(2);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('runs custom SQL only against the isolated account snapshot', async () => {
    const result = body(await call('mail_analytics_query', { sql: 'SELECT account_id, subject FROM emails_analytics ORDER BY id' }));
    expect(result.success).toBe(true); expect(result.rows).toEqual([{ account_id: 1, subject: 'allowed one' }, { account_id: 1, subject: 'allowed two' }]);
    const path = join(root, 'secret-fixture'); writeFileSync(path, 'synthetic secret', { mode: 0o600 });
    const denied = body(await call('mail_analytics_query', { sql: `SELECT * FROM read_text('${path}')` }));
    expect(denied.success).toBe(false); expect(JSON.stringify(denied)).not.toContain('synthetic secret'); expect(JSON.stringify(denied)).not.toContain(root);
  });
  it('rejects revocation both on discovery and direct handlers inside an existing context', async () => {
    const credential = issueAccessGrant({ label: 'revoked', accountIds: [1] });
    await expect(withAccessToken(credential.token, async () => {
      revokeAccessGrant(credential.grant.id);
      expect(() => canDiscoverTool('mail_search')).toThrow('Access denied');
      await expect(tool('mail_search').handler({})).rejects.toThrow('Access denied');
    })).rejects.toThrow('Access denied');
    await expect(call('health_check', {}, credential.token)).rejects.toThrow('Access denied');
  });
  it('returns account-scoped labels, rules, watch state, sync history and local archive statistics', async () => {
    getDatabase().exec(`UPDATE emails SET labels = '["allowed-label"]' WHERE account_id = 1;
      UPDATE emails SET labels = '["forbidden-label"]' WHERE account_id = 2;
      UPDATE rules SET conditions = '[{"field":"subject","operator":"contains","value":"allowed"}]', actions = '[{"type":"mark_read"}]';`);
    expect(body(await call('mail_list_labels', {})).labels).toEqual([{ label: 'allowed-label', count: 2, accountId: 1 }]);
    const rules = body(await call('mail_list_rules', { activeOnly: true }));
    expect(rules.success).toBe(true); expect(rules.rules.map((r: { id: number }) => r.id)).toEqual([31]);
    const watch = body(await call('mail_watch_status', { includeNotifications: true }));
    expect(watch.accounts.map((a: { accountId: number }) => a.accountId)).toEqual([1]);
    const { initSyncMetricsTable } = await import('../storage/services/sync-metrics.js'); initSyncMetricsTable();
    const sync = body(await call('mail_sync_stats', { includeHistory: true, includeErrors: true, includeCacheStats: true }));
    expect(JSON.stringify(sync)).not.toContain('forbidden');
    expect(body(await call('mail_attachment_stats', {})).totalAttachments).toBe(0);
    expect(body(await call('mail_find_duplicates', {})).totalDuplicateGroups).toBe(0);
    expect(body(await call('mail_list_staged', {})).emails).toEqual([]);
    for (const args of [{}, { stats: true }, { ruleId: 31 }, { emailId: 11 }]) {
      const audit = body(await call('mail_get_audit_log', args));
      expect(audit.success).toBe(true); expect(JSON.stringify(audit)).not.toContain('forbidden');
    }
    expect(JSON.stringify(body(await call('mail_deletion_log', {})))).not.toContain('forbidden');
  });
  it('creates, previews and deletes only an authorized local rule without provider writes', async () => {
    const created = body(await call('mail_create_rule', { name: 'scoped fixture', trigger: 'manual',
      conditions: [{ field: 'subject', operator: 'contains', value: 'allowed' }], actions: [{ type: 'mark_read' }] }, ownerToken));
    expect(created.success).toBe(true); expect(created.rule.accountId).toBe(1);
    const preview = body(await call('mail_apply_rule', { ruleId: created.rule.id, dryRun: true }, ownerToken));
    expect(preview.success).toBe(true); expect(JSON.stringify(preview)).not.toContain('forbidden');
    const repeat = body(await call('mail_apply_rule', { ruleId: created.rule.id }, ownerToken));
    expect(repeat.previewId).toBe(preview.previewId);
    expect(preview.previewId).toMatch(/^[a-f0-9]{64}$/);
    getDatabase().prepare("UPDATE rules SET actions=? WHERE id=?").run(JSON.stringify([{type:'mark_unread'}]),created.rule.id);
    const stale = body(await call('mail_apply_rule', { ruleId: created.rule.id, dryRun:false, previewId:preview.previewId }, ownerToken));
    expect(stale.success).toBe(false);
    expect(stale.message).toContain('confirm its exact preview ID');
    const fresh = body(await call('mail_apply_rule', { ruleId: created.rule.id }, ownerToken));
    expect(fresh.previewId).not.toBe(preview.previewId);
    expect(body(await call('mail_apply_rule', { ruleId: created.rule.id, dryRun:false, previewId:fresh.previewId }, ownerToken)).success).toBe(true);
    const replay = body(await call('mail_apply_rule', { ruleId: created.rule.id, dryRun:false, previewId:fresh.previewId }, ownerToken));
    expect(replay.success).toBe(false);
    expect(replay.message).toContain('already applied');
    expect(body(await call('mail_delete_rule', { ruleId: created.rule.id }, ownerToken)).success).toBe(true);
    expect(getDatabase().prepare('SELECT id FROM rules WHERE id = 32').get()).toEqual({ id: 32 });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('recovers reviewed local rules across crashes before and after commit', async () => {
    const ruleId = 31;
    const db = getDatabase();
    const setActions = (actions: object[]) => db.prepare('UPDATE rules SET actions=? WHERE id=?')
      .run(JSON.stringify(actions), ruleId);
    const actions = [{ type: 'add_label', value: 'crash-fixture' }];
    db.prepare('UPDATE rules SET conditions=? WHERE id=?').run('[]', ruleId);
    setActions(actions);
    const preview = async () => body(await call('mail_apply_rule', { ruleId }, ownerToken));
    const apply = async (previewId: string) => body(await call('mail_apply_rule', { ruleId, previewId, dryRun: false }, ownerToken));
    const first = await preview();
    setActions([{ type: 'forward', value: 'fixture@example.invalid' }]);
    expect((await apply((await preview()).previewId)).message).toContain('separate authorization');
    setActions(actions);
    expect((await apply(first.previewId)).message).toContain('confirm its exact preview ID');

    const countAudit = () => db.prepare('SELECT count(*) AS n FROM audit_log WHERE rule_id=?').get(ruleId);
    const before = countAudit();
    setActions([...actions, { type: 'remove_label' }]);
    expect((await apply((await preview()).previewId)).message).toContain('rolled back');
    const countChanged = () => db.prepare("SELECT count(*) AS n FROM emails WHERE labels LIKE '%crash-fixture%'").get();
    expect(countChanged()).toEqual({ n: 0 });
    expect(countAudit()).toEqual(before);

    setActions(actions);
    const { previewId } = await preview();
    // Kill the writer inside SQLite, then kill a second writer after commit before it returns a response.
    const killWriter = (duringUpdate: boolean) => {
      const script = `
        import { readFileSync } from 'node:fs';
        import { initDatabase, getDatabase } from './src/storage/database.ts';
        import { withAccessToken } from './src/security/access.ts';
        import { mailApplyRuleTool } from './src/mcp/tools/mail-apply-rule.ts';
        const { token, args, duringUpdate } = JSON.parse(readFileSync(0, 'utf8'));
        await initDatabase();
        if (duringUpdate) {
          const db = getDatabase();
          db.function('interrupt_writer', () => process.kill(process.pid, 'SIGKILL'));
          db.exec('CREATE TEMP TRIGGER interrupt_rule AFTER UPDATE OF labels ON emails BEGIN SELECT interrupt_writer(); END');
        }
        const result = await withAccessToken(token, () => mailApplyRuleTool.handler(args));
        if (!JSON.parse(result.content[0].text).success || duringUpdate) process.exit(1);
        process.kill(process.pid, 'SIGKILL');
      `;
      const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
        input: JSON.stringify({ token: ownerToken, args: { accountId: 1, ruleId, dryRun: false, previewId }, duringUpdate }),
        encoding: 'utf8', timeout: 20000,
      });
      expect(child.signal, child.stderr).toBe('SIGKILL');
    };
    killWriter(true);
    expect(countChanged()).toEqual({ n: 0 });
    expect(countAudit()).toEqual(before);
    killWriter(false);
    expect(countChanged()).toEqual({ n: 2 });
    const committed = countAudit();
    expect((await apply(previewId)).message).toContain('already applied');
    expect(countAudit()).toEqual(committed);
  }, 60000);
  it('exports only selected account rows and provides all analytics sections', async () => {
    mkdirSync(join(root, 'exports'), { mode: 0o700, recursive: true });
    writeFileSync(join(root, 'exports', 'forbidden-account.parquet'), 'synthetic private file', { mode: 0o600 });
    const summary = body(await call('mail_analytics_summary', { syncFirst: true, sections: ['storage', 'topSenders', 'domains', 'labels', 'volume', 'unread'] }));
    expect(summary.storage.totalEmails).toBe(2); expect(JSON.stringify(summary)).not.toContain('forbidden');
    const openExport = body(await call('mail_export_open_format', { format: 'eml' }, ownerToken));
    expect(openExport).toMatchObject({ format: 'eml', exportedOriginals: 0, coverage: { normalizedEmails: 2, withoutPreservedSource: 2 } });
    const combinedExport = body(await call('mail_export_open_format', { accountIds: [1, 2], format: 'eml' }, multiAccountToken));
    expect(combinedExport).toMatchObject({ format: 'eml', exportedOriginals: 0, coverage: { normalizedEmails: 3, withoutPreservedSource: 3 } });
    await expect(call('mail_export_open_format', { accountIds: [1, 2], format: 'eml' }, ownerToken)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    const exported = body(await call('mail_export_parquet', { type: 'both' }, ownerToken));
    expect(JSON.stringify(exported)).not.toContain('forbidden-account');
    expect(exported.existingExports).toHaveLength(1);
    expect(exported.exports.find((e: { type: string }) => e.type === 'emails').success).toBe(true);
    expect(exported.exports.find((e: { type: string }) => e.type === 'attachments')).toMatchObject({ success: false, rowCount: 0, error: 'No attachments to export' });
    expect(exported.exports.find((e: { type: string }) => e.type === 'emails').rowCount).toBe(2);
    await expect(call('mail_export_parquet', { outputDir: join(root, 'outside-exports') }, ownerToken)).rejects.toThrow('Invalid output directory');
    const extracted = body(await call('mail_extract_attachments', { dryRun: true }, ownerToken));
    expect(extracted.extracted).toEqual([]); expect(extracted.errors).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

});
