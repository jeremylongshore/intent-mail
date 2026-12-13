/** Real CLI child processes; all mail and credentials live in an isolated synthetic archive. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import type { ChatInputCommandInteraction } from 'discord.js';
const root = mkdtempSync(join(tmpdir(), 'intentmail-cli-transport-'));
const mask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const { initDatabase, getDatabase, closeDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { issueAccessGrant, revokeAccessGrant, withAccessToken } = await import('./access.js');
const { writeContentPolicy } = await import('./content-policy.js');
const { writeAccessTokenFile } = await import('./credential-file.js');
const { mailSearchTool } = await import('../mcp/tools/mail-search.js');
const { route } = await import('../web/server/router.js');
const { executeInboxCommand } = await import('../discord/commands/inbox.js');
function credential(accounts: number[], caps: ('read' | 'draft')[] = ['read']) {
  const grant = issueAccessGrant({ label: 'CLI fixture', accountIds: accounts, capabilities: caps });
  const file = join(root, `${grant.grant.id}.token`); writeAccessTokenFile(file, grant.token); return { ...grant, file };
}
function cli(args: string[], file = ''): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', ...args], {
      env: { PATH: process.env.PATH ?? '', HOME: root, XDG_CONFIG_HOME: root, NO_COLOR: '1',
        INTENTMAIL_DB_PATH: join(root, 'mail.db'), INTENTMAIL_ACCESS_TOKEN_FILE: file }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = ''; let stderr = '';
    const timeout = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI fixture exceeded deadline')); }, 20_000);
    child.stdout.on('data', data => { stdout += String(data); }); child.stderr.on('data', data => { stderr += String(data); });
    child.on('error', error => { clearTimeout(timeout); reject(error); });
    child.on('close', code => { clearTimeout(timeout); resolve({ code, stdout, stderr }); });
  });
}
beforeAll(async () => {
  await initDatabase(); runMigrations();
  getDatabase().exec(`INSERT INTO accounts(id,provider,backend,email) VALUES
    (1,'imap','imap','first@example.invalid'),(2,'imap','imap','second@example.invalid'),(3,'imap','imap','empty@example.invalid');
    INSERT INTO emails(id,account_id,provider_message_id,from_address,to_addresses,subject,body_text,date,labels) VALUES
    (11,1,'a','first@example.invalid','[]','needle first','first body','2026-01-01','["INBOX"]'),
    (21,2,'b','second@example.invalid','[]','needle second','second body','2026-01-02','["INBOX"]');`);
});
afterAll(() => { closeDatabase(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });
describe('CLI authorization and archive parity', () => {
  it('persists owner-managed disclosure choices through the real CLI and replaces them atomically', async () => {
    const policyFile = join(root, 'policy.json');
    const initial = await cli(['policy', 'show', '1']);
    expect(initial.code).toBe(0); expect(JSON.parse(initial.stdout).policy.cloudProviders).toEqual([]);
    writeFileSync(policyFile, JSON.stringify({ cloudProviders: ['openai'], externalClients: ['mcp'] }), { mode: 0o600 });
    const approved = await cli(['policy', 'set', '1', '--file', policyFile]);
    expect(approved.code).toBe(0); expect(JSON.parse(approved.stdout).policy.cloudProviders).toEqual(['openai']);
    writeFileSync(policyFile, JSON.stringify({ cloudProviders: ['unsupported'] }));
    expect((await cli(['policy', 'set', '1', '--file', policyFile])).code).toBe(1);
    expect(JSON.parse((await cli(['policy', 'show', '1'])).stdout).policy.cloudProviders).toEqual(['openai']);
    writeFileSync(policyFile, '{}');
    const cleared = await cli(['policy', 'set', '1', '--file', policyFile]);
    expect(cleared.code).toBe(0); expect(JSON.parse(cleared.stdout).policy).toEqual({ cloudProviders: [], externalClients: [], attachmentTextSearch: false, localModel: null, exportsAllowed: false, archive: null });
    for (const account of ['0', 'not-an-id', '9007199254740992']) expect((await cli(['policy', 'show', account])).code).toBe(1);
  }, 30_000);
  it('fails closed without a credential for inbox, search, compose and IMAP collection', async () => {
    for (const args of [['inbox', '--json'], ['search', 'needle', '--json'], ['compose'], ['imap', 'sync', '1']]) {
      const result = await cli(args); expect(result.code).toBe(1); expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Command failed'); expect(result.stderr).not.toContain('first body');
    }
  }, 120_000);
  it('uses the same account and local IDs as MCP and preserves an honestly empty mailbox', async () => {
    const grant = credential([1]);
    const inbox = await cli(['inbox', '--json'], grant.file);
    expect(inbox.code).toBe(0); expect(JSON.parse(inbox.stdout).emails.map((e: { id: number }) => e.id)).toEqual([11]);
    const search = await cli(['search', 'needle', '--json'], grant.file); expect(search.code).toBe(0);
    const mcp = JSON.parse((await withAccessToken(grant.token, () => mailSearchTool.handler({ query: 'needle' }))).content[0].text);
    expect(JSON.parse(search.stdout).emails.map((r: { id: number }) => r.id)).toEqual(mcp.emails.map((e: { id: number }) => e.id));
    const read = await cli(['archive', 'preview', '11'], grant.file);
    expect(read.code).toBe(0); expect(JSON.parse(read.stdout)).toMatchObject({ emailId: 11, text: 'first body' });
    const web = await withAccessToken(grant.token, () => route({ method: 'GET', path: '/api/messages', query: { query: 'needle' }, body: {} }));
    expect(web.body).toMatchObject({ emails: [{ id: 11 }] });
    writeContentPolicy(1, { externalClients: ['discord'] });
    const bindings = join(root, 'discord.json'); process.env.INTENTMAIL_DISCORD_BINDINGS_FILE = bindings;
    writeFileSync(bindings, JSON.stringify({ users: { '111111111111111111': { accountId: 1, credentialFile: grant.file } } }), { mode: 0o600 });
    let chat = '';
    await executeInboxCommand({ user: { id: '111111111111111111' }, options: { getInteger: () => null, getString: () => null },
      deferReply: async () => undefined, editReply: async (payload: unknown) => { chat = JSON.stringify(payload); },
    } as unknown as ChatInputCommandInteraction);
    expect(chat).toContain('ID: 11'); expect(chat).not.toContain('ID: 21'); expect(chat).not.toContain('needle second');
    delete process.env.INTENTMAIL_DISCORD_BINDINGS_FILE;
    expect(inbox.stdout + search.stdout).not.toContain('second'); expect(inbox.stderr + search.stderr).not.toContain(grant.token);
    const empty = await cli(['inbox', '--json'], credential([3]).file); expect(JSON.parse(empty.stdout)).toMatchObject({ emails: [], total: 0, schemaVersion: 1 });
  }, 120_000);
  it('continues the same snapshot across CLI processes, MCP, HTTP and Discord', async () => {
    const db = getDatabase();
    db.exec(`INSERT INTO emails(id,account_id,provider_message_id,from_address,to_addresses,subject,date,labels)
      VALUES(12,1,'cursor-fixture','first@example.invalid','[]','needle newer','2026-01-03','["INBOX"]')`);
    const grant = credential([1]);
    const first = await cli(['search', 'needle OR subject:absent', '--json', '--limit', '1'], grant.file);
    expect(first.code).toBe(0);
    const page = JSON.parse(first.stdout); expect(page.emails.map((e: { id: number }) => e.id)).toEqual([12]);
    db.exec("UPDATE emails SET subject='updated after capture' WHERE id=11");
    const second = await cli(['search', '--json', '--cursor', page.nextCursor], grant.file);
    expect(second.code).toBe(0); const continued = JSON.parse(second.stdout);
    expect(continued).toMatchObject({ snapshotId: page.snapshotId, total: 2, hasMore: false, emails: [{ id: 11, subject: 'needle first' }] });
    const mcp = JSON.parse((await withAccessToken(grant.token, () => mailSearchTool.handler({ cursor: page.nextCursor }))).content[0].text);
    expect(mcp.emails).toEqual(continued.emails);
    const web = await withAccessToken(grant.token, () => route({ method: 'GET', path: '/api/messages', query: { cursor: page.nextCursor } }));
    expect(web.body).toMatchObject({ emails: continued.emails, snapshotId: page.snapshotId });
    writeContentPolicy(1, { externalClients: ['discord'] });
    const bindings = join(root, 'discord-cursor.json'); process.env.INTENTMAIL_DISCORD_BINDINGS_FILE = bindings;
    writeFileSync(bindings, JSON.stringify({ users: { '111111111111111111': { accountId: 1, credentialFile: grant.file } } }), { mode: 0o600 });
    let chat = '';
    await executeInboxCommand({ user: { id: '111111111111111111' }, options: { getInteger: () => null, getString: (key: string) => key === 'cursor' ? page.nextCursor : null },
      deferReply: async () => undefined, editReply: async (payload: unknown) => { chat = JSON.stringify(payload); },
    } as unknown as ChatInputCommandInteraction);
    expect(chat).toContain('ID: 11'); expect(chat).toContain('needle first'); expect(chat).not.toContain('updated after capture');
    delete process.env.INTENTMAIL_DISCORD_BINDINGS_FILE;
    const foreign = await cli(['search', '--json', '--cursor', page.nextCursor], credential([1]).file);
    expect(foreign.code).toBe(1); expect(foreign.stdout).toBe('');
    revokeAccessGrant(grant.grant.id);
    expect((await cli(['search', '--json', '--cursor', page.nextCursor], grant.file)).code).toBe(1);
    db.exec("DELETE FROM emails WHERE id=12; UPDATE emails SET subject='needle first' WHERE id=11");
  }, 120_000);
  it('requires explicit multi-account selection and rejects a foreign account', async () => {
    const both = credential([1, 2]);
    expect((await cli(['inbox', '--json'], both.file)).code).toBe(1);
    const selected = await cli(['inbox', '--json', '--account', '2'], both.file);
    expect(selected.code).toBe(0); expect(selected.stdout).toContain('needle second'); expect(selected.stdout).not.toContain('first body');
    const first = credential([1]);
    const denied = await cli(['inbox', '--json', '--account', '2'], first.file);
    expect(denied.code).toBe(1); expect(denied.stdout).toBe('');
  }, 120_000);
  it('persists saved searches across CLI restarts while isolating their account and credential scope', async () => {
    getDatabase().exec(`INSERT INTO emails(id,account_id,provider_message_id,from_address,to_addresses,subject,body_text,date,labels)
      VALUES(12,1,'saved-search-cursor','first@example.invalid','[]','needle newer','newer body','2026-01-03','["INBOX"]')`);
    const grant = credential([1]);
    const saved = await cli(['saved-search', 'save', 'invoices', 'needle', '--account', '1'], grant.file);
    expect(saved.code).toBe(0); expect(JSON.parse(saved.stdout)).toMatchObject({
      schemaVersion: 1, savedSearch: { name: 'invoices', accountId: 1, query: 'needle' },
    });
    const listed = await cli(['saved-search', 'list', '--account', '1'], grant.file);
    expect(JSON.parse(listed.stdout).savedSearches).toHaveLength(1);
    const firstPage = await cli(['saved-search', 'run', 'invoices', '--account', '1', '--limit', '1'], grant.file);
    expect(firstPage.code).toBe(0); expect(JSON.parse(firstPage.stdout).page.emails.map((email: { id: number }) => email.id)).toEqual([12]);
    const cursor = JSON.parse(firstPage.stdout).page.nextCursor;
    const nextPage = await cli(['saved-search', 'run', 'invoices', '--account', '1', '--cursor', cursor], grant.file);
    expect(nextPage.code).toBe(0); expect(JSON.parse(nextPage.stdout).page.emails.map((email: { id: number }) => email.id)).toEqual([11]);
    const otherCredential = credential([1]);
    expect(JSON.parse((await cli(['saved-search', 'list', '--account', '1'], otherCredential.file)).stdout).savedSearches).toEqual([]);
    expect((await cli(['saved-search', 'run', 'invoices', '--account', '2'], grant.file)).code).toBe(1);
    expect((await cli(['saved-search', 'delete', 'invoices', '--account', '1'], grant.file)).code).toBe(0);
    expect(JSON.parse((await cli(['saved-search', 'list', '--account', '1'], grant.file)).stdout).savedSearches).toEqual([]);
    getDatabase().exec('DELETE FROM emails WHERE id=12');
  }, 120_000);
  it('rejects mailbox and AI operations without their capabilities', async () => {
    const first = credential([1]);
    for (const args of [['compose'], ['compose', '--ai'], ['imap', 'sync', '1']]) {
      const denied = await cli(args, first.file); expect(denied.code).toBe(1); expect(denied.stdout).toBe('');
    }
    const draft = credential([1], ['read', 'draft']); expect((await cli(['compose', '--ai'], draft.file)).code).toBe(1);
  }, 40_000);
  it('rejects revoked credentials and disabled accounts', async () => {
    const first = credential([1]); const both = credential([1, 2]);
    revokeAccessGrant(first.grant.id); expect((await cli(['search', 'needle', '--json'], first.file)).code).toBe(1);
    getDatabase().exec('UPDATE accounts SET is_active=0 WHERE id=2');
    try { expect((await cli(['inbox', '--json', '--account', '2'], both.file)).code).toBe(1); }
    finally { getDatabase().exec('UPDATE accounts SET is_active=1 WHERE id=2'); }
  }, 30_000);
});
