import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = mkdtempSync(join(tmpdir(), 'intentmail-mcp-transport-'));
const oldMask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const { initDatabase, closeDatabase, getDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { issueAccessGrant, revokeAccessGrant } = await import('./access.js');
const { writeAccessTokenFile } = await import('./credential-file.js');
const { writeContentPolicy } = await import('./content-policy.js');
const tokenFile = join(root, 'client.token');

beforeAll(async () => {
  await initDatabase(); runMigrations();
  getDatabase().exec(`INSERT INTO accounts (id, provider, backend, email) VALUES
    (1, 'imap', 'imap', 'first@example.invalid'), (2, 'imap', 'imap', 'second@example.invalid');
    INSERT INTO emails (id, account_id, provider_message_id, from_address, to_addresses, subject, date) VALUES
    (11, 1, 'one', 'first@example.invalid', '[]', 'first account fixture', '2026-01-01'),
    (21, 2, 'two', 'second@example.invalid', '[]', 'second account fixture', '2026-01-02');`);
  for (const id of [1, 2]) writeContentPolicy(id, { externalClients: ['mcp'] });
});
afterAll(() => { closeDatabase(); process.umask(oldMask); rmSync(root, { recursive: true, force: true }); });

function connection(file: string, extra: Record<string, string> = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--import', 'tsx', 'src/index.ts'], stderr: 'pipe',
    env: { PATH: process.env.PATH ?? '', HOME: root, INTENTMAIL_DB_PATH: join(root, 'mail.db'), INTENTMAIL_ACCESS_TOKEN_FILE: file, ...extra },
  });
  let stderr = '';
  transport.stderr?.on('data', chunk => { stderr += String(chunk); });
  const client = new Client({ name: 'synthetic-authorization-test', version: '1.0.0' });
  return { client, transport, stderr: () => stderr };
}

describe('real MCP stdio authorization', () => {
  it('filters discovery, denies writes and account escape, rereads rotated files and observes durable revocation', async () => {
    const first = issueAccessGrant({ label: 'first transport fixture', accountIds: [1] });
    const second = issueAccessGrant({ label: 'second transport fixture', accountIds: [2] });
    writeAccessTokenFile(tokenFile, first.token);
    const connectionState = connection(tokenFile);
    const { client, transport } = connectionState;
    try {
      await client.connect(transport);
      const names = (await client.listTools()).tools.map(tool => tool.name);
      expect(names).toContain('mail_search'); expect(names).not.toContain('mail_send'); expect(names).not.toContain('mail_action');
      const result = await client.callTool({ name: 'mail_search', arguments: {} });
      expect(JSON.stringify(result)).toContain('first account fixture'); expect(JSON.stringify(result)).not.toContain('second account fixture');
      await expect(client.callTool({ name: 'mail_search', arguments: { accountId: 2 } })).rejects.toThrow('Access denied');
      await expect(client.callTool({ name: 'mail_action', arguments: { emailId: 11, op: 'archive' } })).rejects.toThrow('Access denied');
      // Rotation by the private file owner takes effect on the next request.
      writeFileSync(tokenFile, `${second.token}\n`, { mode: 0o600 });
      const rotated = await client.callTool({ name: 'mail_search', arguments: {} });
      expect(JSON.stringify(rotated)).toContain('second account fixture'); expect(JSON.stringify(rotated)).not.toContain('first account fixture');
      writeContentPolicy(2, {});
      await expect(client.callTool({ name: 'mail_search', arguments: {} })).rejects.toThrow('disclosure');
      await expect(client.listTools()).rejects.toThrow('disclosure');
      writeContentPolicy(2, { externalClients: ['mcp'] });
      revokeAccessGrant(second.grant.id);
      await expect(client.listTools()).rejects.toThrow('Access denied');
      await expect(client.callTool({ name: 'mail_search', arguments: {} })).rejects.toThrow('Access denied');
      expect(connectionState.stderr()).not.toContain(first.token); expect(connectionState.stderr()).not.toContain(second.token);
    } finally { await client.close(); }
  }, 30_000);

  it('refuses a valid credential until the account explicitly permits MCP output', async () => {
    writeContentPolicy(1, {});
    const file = join(root, 'denied.token');
    writeAccessTokenFile(file, issueAccessGrant({ label: 'denied MCP fixture', accountIds: [1] }).token);
    const { client, transport } = connection(file);
    try { await expect(client.connect(transport)).rejects.toThrow(); }
    finally { await client.close(); writeContentPolicy(1, { externalClients: ['mcp'] }); }
  }, 30_000);
  it('traces calls to a private file without query or mail text', async () => {
    const file = join(root, 'traced.token'); const traceFile = join(root, 'trace', 'calls.jsonl');
    writeAccessTokenFile(file, issueAccessGrant({ label: 'trace fixture', accountIds: [1] }).token);
    const { client, transport } = connection(file, { INTENTMAIL_TRACE_FILE: traceFile });
    try {
      await client.connect(transport);
      await client.callTool({ name: 'mail_search', arguments: { query: 'fixture', limit: 5 } });
      await client.callTool({ name: 'mail_preview', arguments: { emailId: 11 } });
      await expect(client.callTool({ name: 'mail_search', arguments: { accountId: 2 } })).rejects.toThrow('Access denied');
    } finally { await client.close(); }
    const raw = readFileSync(traceFile, 'utf8'); const lines = raw.trim().split('\n').map(line => JSON.parse(line));
    expect(lines).toMatchObject([
      { v: 1, call: 1, client: 'synthetic-authorization-test', tool: 'mail_search', ok: true, results: 1, total: 1, ids: [11] },
      { call: 2, tool: 'mail_preview', ok: true, openedId: 11 }, { call: 3, tool: 'mail_search', ok: false }]);
    expect(lines[0].ms).toBeGreaterThan(0); expect(lines[0].bytes).toBeGreaterThan(0);
    for (const text of ['fixture', 'example.invalid', 'first account']) expect(raw).not.toContain(text);
    expect(statSync(traceFile).mode & 0o777).toBe(0o600);
  }, 30_000);
  it('refuses to start without a private credential file', async () => {
    const { client, transport } = connection('');
    try { await expect(client.connect(transport)).rejects.toThrow(); }
    finally { await client.close(); }
  }, 30_000);
});
