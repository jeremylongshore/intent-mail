import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';

vi.mock('mailparser', async importOriginal => {
  const actual = await importOriginal<typeof import('mailparser')>();
  return { ...actual, simpleParser: vi.fn(actual.simpleParser) };
});
const parser = await import('mailparser');
const actualParser = await vi.importActual<typeof import('mailparser')>('mailparser');
const root = mkdtempSync(join(tmpdir(), 'intentmail-groups-')); const mask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const { initDatabase, closeDatabase, getDatabase } = await import('./database.js');
const { runMigrations } = await import('./migrations.js');
const { createAccount } = await import('./services/account-storage.js');
const { upsertEmail } = await import('./services/email-storage.js');
const { captureOriginal, commitSourceArchive, readOriginal, markArchivePartUnavailable } = await import('./services/source-archive.js');
const { rebuildMessageEvidence, getMessageGroup, setMessageGrouping } = await import('./services/message-groups.js');
const { issueAccessGrant, withAccessToken, withAccount, revokeAccessGrant } = await import('../security/access.js');
const { acquireSyncLease, releaseSyncLease, withSyncLease, runAccountMaintenance } = await import('../sync/account-lease.js');
const { writeAccessTokenFile } = await import('../security/credential-file.js');
const { mailMessageGroupTool } = await import('../mcp/tools/mail-message-group.js');
const { mailGroupingSetTool } = await import('../mcp/tools/mail-grouping-set.js');
const { mailGroupingRebuildTool } = await import('../mcp/tools/mail-grouping-rebuild.js');
const { approveFixtureAccount } = await import('../../tests/helpers/account-permissions.js');
const { EmailProvider } = await import('../types/account.js');
let sequence = 0;
function account() {
  const id = createAccount({ provider: EmailProvider.IMAP, email: `groups-${++sequence}@example.invalid` }).id;
  approveFixtureAccount(id); return id;
}
const mime = (headers = 'Message-ID: <original@x>', body = 'same body') => Buffer.from([
  'From: Alice <alice@example.invalid>', 'Date: Tue, 08 Dec 2026 12:00:00 +0000', 'Subject: Same subject', headers,
  'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', body,
].join('\r\n'));
async function message(accountId: number, bytes = mime(), options: { thread?: string; reconstructed?: boolean } = {}) {
  const email = upsertEmail({ accountId, providerMessageId: `remote-${++sequence}`, threadId: options.thread,
    from: { address: 'alice@example.invalid' }, to: [], subject: 'Same subject', bodyText: 'same body',
    snippet: 'synthetic snippet', date: '2026-12-08T12:00:00Z' });
  const sourceId = await captureOriginal({ accountId, folderId: 'INBOX', epoch: '1', remoteId: email.providerMessageId }, [bytes],
    { provenance: options.reconstructed ? 'reconstructed' : 'provider-original' });
  getDatabase().transaction(() => commitSourceArchive(accountId, sourceId, email.id))();
  return { email, sourceId, bytes };
}
beforeAll(async () => { await initDatabase(); runMigrations(); });
afterEach(() => { vi.mocked(parser.simpleParser).mockReset().mockImplementation(actualParser.simpleParser); });
afterAll(() => { closeDatabase(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });

describe('persistent scoped grouping index', () => {
  it('exposes scoped MCP and actual CLI rebuild/read/override flows without requiring provider access', async () => {
    const a = account(); const b = account(); const one = await message(a); const two = await message(a); const forbidden = await message(b);
    const owner = issueAccessGrant({ label: 'group operator', accountIds: [a], capabilities: ['read', 'write', 'sync'] });
    const tokenFile = join(root, 'group-token'); writeAccessTokenFile(tokenFile, owner.token);
    const cli = (args: string[]) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', 'archive', ...args], {
        env: { PATH: process.env.PATH, HOME: root, INTENTMAIL_DB_PATH: join(root, 'mail.db'), INTENTMAIL_ACCESS_TOKEN_FILE: tokenFile },
        stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000,
      });
      let stdout = ''; let stderr = '';
      child.stdout.on('data', data => { stdout += data; }); child.stderr.on('data', data => { stderr += data; });
      child.on('error', reject); child.on('close', code => resolve({ code, stdout, stderr }));
    });
    const rebuilt = await cli(['rebuild-groups', String(a)]);
    expect(rebuilt.code).toBe(0); expect(JSON.parse(rebuilt.stdout)).toEqual({ processed: 2, remaining: 0 });
    await withAccessToken(owner.token, async () => {
      const result = JSON.parse((await mailMessageGroupTool.handler({ emailId: one.email.id, kind: 'duplicates' })).content[0].text);
      expect(result.memberIds).toEqual([one.email.id, two.email.id]);
      await expect(mailMessageGroupTool.handler({ emailId: one.email.id, kind: 'duplicates', accountIds: [a, b] })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      for (const emailId of [forbidden.email.id, 999999]) await expect(mailMessageGroupTool.handler({ emailId, kind: 'thread' })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      const schedule = () => getDatabase().prepare('SELECT epoch,owner,expires_at FROM sync_schedule WHERE account_id=?').get(a);
      const beforeDenied = schedule();
      await expect(mailGroupingRebuildTool.handler({ accountId: a, refreshEmailId: forbidden.email.id })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      expect(schedule()).toEqual(beforeDenied);
      expect(JSON.parse((await mailGroupingRebuildTool.handler({ accountId: a, limit: 1 })).content[0].text)).toEqual({ processed: 0, remaining: 0 });
      await mailGroupingSetTool.handler({ emailId: one.email.id, expectedRevision: 0, duplicatesEnabled: false, threadsEnabled: true });
      await expect(mailGroupingSetTool.handler({ emailId: one.email.id, expectedRevision: 0, duplicatesEnabled: true, threadsEnabled: true })).rejects.toMatchObject({ code: 'GROUP_REVISION_CONFLICT' });
    });
    const read = await cli(['group', String(one.email.id), '--kind', 'duplicates']);
    expect(read.code).toBe(0); expect(JSON.parse(read.stdout).memberIds).toEqual([one.email.id]);
    const reset = await cli(['set-grouping', String(one.email.id), '--revision', '1', '--duplicates', 'auto', '--threads', 'auto']);
    expect(reset.code).toBe(0); expect(JSON.parse(reset.stdout).overrideRevision).toBe(2);
    const denied = await cli(['group', String(one.email.id), '--kind', 'duplicates', '--accounts', `${a},${b}`]);
    expect(denied.code).not.toBe(0);
    expect([rebuilt, read, reset, denied].map(v => v.stdout + v.stderr).join('')).not.toContain(owner.token);
  }, 30000);
  it('local maintenance preserves provider failure history on both success and local error', async () => {
    const a = account(); await message(a); const db = getDatabase();
    db.prepare("INSERT INTO sync_schedule(account_id,failure_count,failure_code) VALUES(?,3,'TRANSIENT')").run(a);
    const state = () => db.prepare('SELECT owner,expires_at,failure_count,failure_code,next_attempt_at,provider_retry_after_at FROM sync_schedule WHERE account_id=?').get(a);
    const before = state();
    await runAccountMaintenance(a, () => rebuildMessageEvidence(a)); expect(state()).toEqual(before);
    await expect(runAccountMaintenance(a, () => rebuildMessageEvidence(a, 0))).rejects.toThrow('GROUP_INVALID'); expect(state()).toEqual(before);
  });
  it('resumes bounded rebuilds and groups forwarding delivery variants while preserving original bytes', async () => {
    const a = account(); const b = account();
    const one = await message(a); const two = await message(a, mime('Message-ID: <original@x>\r\nTo: alias@example.invalid\r\nReceived: by forwarder.invalid'));
    const three = await message(b, mime('Message-ID: <original@x>\r\nTo: another@example.invalid'));
    expect(() => getMessageGroup(one.email.id, 'duplicates')).toThrow('GROUP_INDEX_INCOMPLETE');
    expect(await rebuildMessageEvidence(a, 1)).toEqual({ processed: 1, remaining: 1 });
    expect(() => getMessageGroup(one.email.id, 'duplicates')).toThrow('GROUP_INDEX_INCOMPLETE');
    expect(await rebuildMessageEvidence(a, 1)).toEqual({ processed: 1, remaining: 0 });
    expect(getMessageGroup(one.email.id, 'duplicates').memberIds).toEqual([one.email.id, two.email.id]);
    await rebuildMessageEvidence(b);
    expect(getMessageGroup(one.email.id, 'duplicates', [a, b]).memberIds).toEqual([one.email.id, two.email.id, three.email.id]);
    for (const item of [one, two, three]) expect(readOriginal(item.email.accountId, item.sourceId)).toEqual(item.bytes);
    closeDatabase(); await initDatabase();
    expect(await rebuildMessageEvidence(a)).toEqual({ processed: 0, remaining: 0 });
    expect(getMessageGroup(one.email.id, 'duplicates').members).toHaveLength(2);
  });
  it('filters scope before dirty state, ambiguity, snippets and counts; narrowed sessions cannot widen', async () => {
    const a = account(); const b = account(); const one = await message(a); const reply = await message(a, mime('Message-ID: <reply@x>\r\nReferences: <original@x>', 'reply'));
    const hidden = await message(b, mime('Message-ID: <original@x>', 'conflicting hidden body'));
    await rebuildMessageEvidence(a);
    const before = getMessageGroup(one.email.id, 'thread');
    expect(before.memberIds).toEqual([one.email.id, reply.email.id]);
    const reader = issueAccessGrant({ label: 'one account', accountIds: [a], capabilities: ['read'] });
    await withAccessToken(reader.token, async () => {
      expect(getMessageGroup(one.email.id, 'thread')).toEqual(before);
      expect(() => getMessageGroup(one.email.id, 'thread', [a, b])).toThrow('Access denied');
      for (const id of [hidden.email.id, 999999]) expect(() => getMessageGroup(id, 'thread')).toThrow('Access denied');
      await expect(rebuildMessageEvidence(a)).rejects.toThrow('Access denied');
      expect(() => setMessageGrouping(one.email.id, { expectedRevision: 0, duplicatesEnabled: false, threadsEnabled: true })).toThrow('Access denied');
    });
    await rebuildMessageEvidence(b);
    expect(getMessageGroup(one.email.id, 'thread')).toEqual(before);
    const both = issueAccessGrant({ label: 'explicit accounts', accountIds: [a, b], capabilities: ['read'] });
    await withAccessToken(both.token, async () => {
      expect(getMessageGroup(one.email.id, 'thread')).toEqual(before);
      expect(getMessageGroup(reply.email.id, 'thread', [a, b]).warnings).toContainEqual({ emailId: reply.email.id, codes: ['AMBIGUOUS_REFERENCE'] });
      await withAccount(a, async () => { expect(() => getMessageGroup(one.email.id, 'thread', [a, b])).toThrow('Access denied'); });
    });
  });
  it('invalidates on relevant content and archive changes, but not flags; deletion cleans derived state', async () => {
    const a = account(); const one = await message(a); await rebuildMessageEvidence(a); const db = getDatabase();
    db.prepare("UPDATE emails SET flags='SEEN' WHERE id=?").run(one.email.id);
    db.transaction(() => commitSourceArchive(a, one.sourceId, one.email.id))();
    expect(await rebuildMessageEvidence(a)).toEqual({ processed: 0, remaining: 0 });
    expect(getMessageGroup(one.email.id, 'duplicates').memberIds).toEqual([one.email.id]);
    db.prepare("UPDATE emails SET subject='changed' WHERE id=?").run(one.email.id);
    expect(() => getMessageGroup(one.email.id, 'duplicates')).toThrow('GROUP_INDEX_INCOMPLETE'); await rebuildMessageEvidence(a);
    markArchivePartUnavailable(a, one.sourceId, 'reference-link', 'REFERENCE_ATTACHMENT');
    expect(() => getMessageGroup(one.email.id, 'duplicates')).toThrow('GROUP_INDEX_INCOMPLETE'); await rebuildMessageEvidence(a);
    expect(getMessageGroup(one.email.id, 'duplicates').warnings[0].codes).toContain('UNAVAILABLE_PARTS');
    db.prepare('DELETE FROM archive_sources WHERE id=?').run(one.sourceId); await rebuildMessageEvidence(a);
    expect(getMessageGroup(one.email.id, 'duplicates').warnings[0].codes).toContain('NORMALIZED_ONLY');
    db.prepare('DELETE FROM emails WHERE id=?').run(one.email.id);
    for (const table of ['message_group_evidence', 'message_group_dirty', 'message_group_references']) {
      expect(db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE account_id=?`).get(a)).toEqual({ n: 0 });
    }
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });
  it('retains the dirty item when content changes during asynchronous parsing', async () => {
    const a = account(); const one = await message(a);
    vi.mocked(parser.simpleParser).mockImplementationOnce(async (...args: Parameters<typeof parser.simpleParser>) => {
      getDatabase().prepare("UPDATE emails SET subject='concurrent change' WHERE id=?").run(one.email.id);
      return actualParser.simpleParser(...args);
    });
    expect(await rebuildMessageEvidence(a)).toEqual({ processed: 0, remaining: 1 });
    expect(() => getMessageGroup(one.email.id, 'duplicates')).toThrow('GROUP_INDEX_INCOMPLETE');
    expect(await rebuildMessageEvidence(a)).toEqual({ processed: 1, remaining: 0 });
  });
  it('rolls back indexed evidence if lease ownership expires at commit', async () => {
    const a = account(); const one = await message(a); const db = getDatabase();
    const lease = acquireSyncLease(a);
    db.exec(`CREATE TRIGGER expire_group_insert AFTER INSERT ON message_group_evidence WHEN NEW.account_id=${a}
      BEGIN UPDATE sync_schedule SET expires_at=0 WHERE account_id=${a}; END;`);
    try {
      await expect(withSyncLease(lease, new AbortController().signal, () => rebuildMessageEvidence(a))).rejects.toMatchObject({ code: 'SYNC_LEASE_LOST' });
      expect(db.prepare('SELECT COUNT(*) n FROM message_group_evidence WHERE account_id=?').get(a)).toEqual({ n: 0 });
      expect(() => getMessageGroup(one.email.id, 'duplicates')).toThrow('GROUP_INDEX_INCOMPLETE');
    } finally { db.exec('DROP TRIGGER expire_group_insert'); releaseSyncLease(lease); }
    expect(await rebuildMessageEvidence(a)).toEqual({ processed: 1, remaining: 0 });
  });
  it('rolls back evidence and retains the queue if revision changes inside the commit transaction', async () => {
    const a = account(); await message(a); const db = getDatabase();
    db.exec(`CREATE TRIGGER change_group_revision AFTER INSERT ON message_group_evidence WHEN NEW.account_id=${a}
      BEGIN UPDATE emails SET group_revision=group_revision+1 WHERE id=NEW.email_id; END;`);
    try {
      await expect(rebuildMessageEvidence(a)).rejects.toThrow('GROUP_REVISION_CONFLICT');
      expect(db.prepare('SELECT COUNT(*) n FROM message_group_evidence WHERE account_id=?').get(a)).toEqual({ n: 0 });
      expect(db.prepare('SELECT COUNT(*) n FROM message_group_dirty WHERE account_id=?').get(a)).toEqual({ n: 1 });
    } finally { db.exec('DROP TRIGGER change_group_revision'); }
    expect(await rebuildMessageEvidence(a)).toEqual({ processed: 1, remaining: 0 });
  });
  it('rechecks revoked grants after parsing and never commits their derived evidence', async () => {
    const a = account(); await message(a);
    const writer = issueAccessGrant({ label: 'revoked during parse', accountIds: [a], capabilities: ['read', 'sync'] });
    vi.mocked(parser.simpleParser).mockImplementationOnce(async (...args: Parameters<typeof parser.simpleParser>) => {
      revokeAccessGrant(writer.grant.id); return actualParser.simpleParser(...args);
    });
    await expect(withAccessToken(writer.token, () => rebuildMessageEvidence(a))).rejects.toThrow('Access denied');
    expect(getDatabase().prepare('SELECT COUNT(*) n FROM message_group_evidence WHERE account_id=?').get(a)).toEqual({ n: 0 });
    expect(await rebuildMessageEvidence(a)).toEqual({ processed: 1, remaining: 0 });
  });
  it('makes overrides reversible with compare-and-swap, without touching original, provider or cache identities', async () => {
    const a = account(); const one = await message(a); const two = await message(a); await rebuildMessageEvidence(a);
    const before = getDatabase().prepare('SELECT * FROM emails WHERE account_id=? ORDER BY id').all(a);
    const group = getMessageGroup(one.email.id, 'duplicates'); expect(group.memberIds).toHaveLength(2);
    const separated = setMessageGrouping(one.email.id, { expectedRevision: 0, duplicatesEnabled: false, threadsEnabled: false });
    expect(separated.overrideRevision).toBe(1); expect(getMessageGroup(one.email.id, 'duplicates').memberIds).toEqual([one.email.id]);
    expect(() => setMessageGrouping(one.email.id, { expectedRevision: 0, duplicatesEnabled: true, threadsEnabled: true })).toThrow('GROUP_REVISION_CONFLICT');
    setMessageGrouping(one.email.id, { expectedRevision: 1, duplicatesEnabled: true, threadsEnabled: true });
    expect(getMessageGroup(one.email.id, 'duplicates').id).toBe(group.id);
    expect(getDatabase().prepare('SELECT * FROM emails WHERE account_id=? ORDER BY id').all(a)).toEqual(before);
    expect(readOriginal(a, one.sourceId)).toEqual(one.bytes); expect(readOriginal(a, two.sourceId)).toEqual(two.bytes);
  });
  it('uses latest originals, preserves historical versions, and rejects body-only and subject-only grouping', async () => {
    const a = account(); const one = await message(a); const two = await message(a); const three = await message(a, mime('Message-ID: <separate@x>'));
    await rebuildMessageEvidence(a); expect(getMessageGroup(one.email.id, 'duplicates').memberIds).toEqual([one.email.id, two.email.id]);
    const latest = mime('Message-ID: <original@x>', 'changed content');
    const next = await captureOriginal({ accountId: a, folderId: 'INBOX', epoch: '1', remoteId: one.email.providerMessageId }, [latest]);
    getDatabase().transaction(() => commitSourceArchive(a, next, one.email.id))();
    await rebuildMessageEvidence(a);
    expect(getMessageGroup(one.email.id, 'duplicates').memberIds).toEqual([one.email.id]);
    expect(getMessageGroup(three.email.id, 'thread').memberIds).toEqual([three.email.id]);
    expect(readOriginal(a, one.sourceId)).toEqual(one.bytes); expect(readOriginal(a, next)).toEqual(latest);
    getDatabase().transaction(() => commitSourceArchive(a, one.sourceId, one.email.id))();
    expect(() => getMessageGroup(one.email.id, 'duplicates')).toThrow('GROUP_INDEX_INCOMPLETE');
    await rebuildMessageEvidence(a);
    expect(getMessageGroup(one.email.id, 'duplicates')).toMatchObject({ memberIds: [one.email.id, two.email.id],
      members: [{ currentSourceId: one.sourceId }, { currentSourceId: two.sourceId }] });
    expect(readOriginal(a, next)).toEqual(latest);
  });
  it('records explicit degraded evidence for missing, reconstructed, malformed and normalized-only originals', async () => {
    const a = account(); const missing = await message(a); const reconstructed = await message(a, mime(), { reconstructed: true });
    const sha = createHash('sha256').update(missing.bytes).digest('hex');
    unlinkSync(join(root, 'blobs', 'objects', 'sha256', sha.slice(0, 2), sha.slice(2, 4), sha));
    // Both identical-byte sources are now missing. Recreate the reconstructed bytes independently.
    const rebuilt = await message(a, mime('Message-ID: <reconstructed@x>'), { reconstructed: true });
    const legacy = upsertEmail({ accountId: a, providerMessageId: 'legacy', from: { address: 'alice@example.invalid' }, to: [], subject: 'same', date: '2026-12-08',
      rawHeaders: { 'Message-ID': 'Message-ID: <legacy@x>', References: '<reconstructed@x>' } });
    await rebuildMessageEvidence(a);
    expect(getMessageGroup(missing.email.id, 'duplicates').warnings[0].codes).toContain('SOURCE_UNAVAILABLE');
    expect(getMessageGroup(reconstructed.email.id, 'duplicates').memberIds).toEqual([reconstructed.email.id]);
    expect(getMessageGroup(rebuilt.email.id, 'duplicates').warnings[0].codes).toContain('RECONSTRUCTED_SOURCE');
    expect(getMessageGroup(legacy.id, 'thread').memberIds).toEqual([rebuilt.email.id, legacy.id]);
    getDatabase().prepare("UPDATE emails SET raw_headers='not json' WHERE id=?").run(legacy.id); await rebuildMessageEvidence(a);
    expect(getMessageGroup(legacy.id, 'duplicates').warnings[0].codes).toContain('INVALID_NORMALIZED_HEADERS');
  });
  it('rebuilds stale algorithm versions and suppresses parser diagnostic text', async () => {
    const a = account(); const one = await message(a); await rebuildMessageEvidence(a);
    getDatabase().prepare('UPDATE message_group_evidence SET version=0 WHERE account_id=?').run(a);
    expect(() => getMessageGroup(one.email.id, 'thread')).toThrow('GROUP_INDEX_INCOMPLETE');
    vi.mocked(parser.simpleParser).mockRejectedValueOnce(new Error('SECRET_CANARY parser text'));
    expect(await rebuildMessageEvidence(a)).toEqual({ processed: 1, remaining: 0 });
    const result = getMessageGroup(one.email.id, 'thread');
    expect(result.warnings[0].codes).toContain('SOURCE_PARSE_FAILED'); expect(JSON.stringify(result)).not.toContain('SECRET_CANARY');
  });
  it('explicitly refreshes degraded evidence after source-file repair without changing source identity', async () => {
    const a = account(); const one = await message(a, mime('Message-ID: <repair@x>')); const two = await message(a, one.bytes);
    const sha = createHash('sha256').update(one.bytes).digest('hex');
    unlinkSync(join(root, 'blobs', 'objects', 'sha256', sha.slice(0, 2), sha.slice(2, 4), sha));
    await rebuildMessageEvidence(a); expect(getMessageGroup(one.email.id, 'duplicates').memberIds).toEqual([one.email.id]);
    expect(await captureOriginal({ accountId: a, folderId: 'INBOX', epoch: '1', remoteId: one.email.providerMessageId }, [one.bytes])).toBe(one.sourceId);
    expect(await rebuildMessageEvidence(a)).toEqual({ processed: 0, remaining: 0 });
    expect(await rebuildMessageEvidence(a, 100, one.email.id)).toEqual({ processed: 1, remaining: 0 });
    expect(await rebuildMessageEvidence(a, 100, two.email.id)).toEqual({ processed: 1, remaining: 0 });
    expect(getMessageGroup(one.email.id, 'duplicates').memberIds).toEqual([one.email.id, two.email.id]);
    expect(readOriginal(a, two.sourceId)).toEqual(one.bytes);
  });
  it('follows indexed membership beyond a rebuild page instead of truncating duplicate counts', async () => {
    const a = account(); const ids: number[] = [];
    for (let i = 0; i < 121; i++) ids.push((await message(a, mime(`Message-ID: <paged@x>\r\nReceived: by relay-${i}.invalid`))).email.id);
    expect(await rebuildMessageEvidence(a)).toEqual({ processed: 100, remaining: 21 });
    expect(() => getMessageGroup(ids[0], 'duplicates')).toThrow('GROUP_INDEX_INCOMPLETE');
    expect(await rebuildMessageEvidence(a)).toEqual({ processed: 21, remaining: 0 });
    const result = getMessageGroup(ids[120], 'duplicates');
    expect(result.memberIds).toEqual(ids); expect(result.members).toHaveLength(121); expect(result.links).toHaveLength(120);
  }, 15000);
  it('moves derived ownership with normalized mail and invalidates before exposing it in the new scope', async () => {
    const a = account(); const b = account();
    const email = upsertEmail({ accountId: a, providerMessageId: 'transfer', from: { address: 'sender@example.invalid' }, to: [], subject: 'transfer',
      date: '2026-12-08', rawHeaders: { 'Message-ID': '<transfer@x>', References: '<parent@x>' } });
    await rebuildMessageEvidence(a); setMessageGrouping(email.id, { expectedRevision: 0, duplicatesEnabled: false, threadsEnabled: false });
    const oldReader = issueAccessGrant({ label: 'previous account', accountIds: [a], capabilities: ['read'] });
    getDatabase().prepare('UPDATE emails SET account_id=? WHERE id=?').run(b, email.id);
    await withAccessToken(oldReader.token, async () => { expect(() => getMessageGroup(email.id, 'thread')).toThrow('Access denied'); });
    expect(() => getMessageGroup(email.id, 'thread')).toThrow('GROUP_INDEX_INCOMPLETE');
    expect(await rebuildMessageEvidence(b)).toEqual({ processed: 1, remaining: 0 });
    expect(getMessageGroup(email.id, 'thread')).toMatchObject({ accountIds: [b], members: [{ accountId: b, overrideRevision: 1 }] });
    expect(getDatabase().prepare('SELECT account_id FROM message_group_references WHERE email_id=?').all(email.id)).toEqual([{ account_id: b }]);
    expect(getDatabase().pragma('foreign_key_check')).toEqual([]);
  });
});
