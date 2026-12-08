/** Inspect and probe the synthetic comparison MCP endpoints; never use live mail. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';
const root = resolve(process.argv[2]);
const mode = process.argv[3];
if (!['pimalaya', 'intentmail', 'mailarchiver'].includes(mode)) throw new Error('Unknown comparison mode');
const client = new Client({ name: 'synthetic-operator-comparison', version: '1.0.0' });
const transport = mode === 'pimalaya' ? new StdioClientTransport({
  command: resolve(process.argv[4]), args: ['-c', join(root, 'himalaya.toml'), '-a', 'personal', 'mcp'], stderr: 'pipe',
}) : mode === 'intentmail' ? new StdioClientTransport({
  command: process.execPath, args: ['dist/index.js'], stderr: 'pipe',
  env: { PATH: process.env.PATH ?? '', INTENTMAIL_DB_PATH: join(root, 'intentmail', 'mail.db'),
    INTENTMAIL_ACCESS_TOKEN_FILE: join(root, 'intentmail', 'reader.token') },
}) : new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${JSON.parse(readFileSync(process.argv[4], 'utf8')).port}/mcp`), {
  requestInit: { headers: { Authorization: `Bearer ${JSON.parse(readFileSync(join(root, 'mailarchiver-keys.json'), 'utf8')).reader}` } },
});
try {
  await client.connect(transport);
  const tools = (await client.listTools()).tools;
  writeFileSync(join(root, `${mode}-mcp-tools.json`), JSON.stringify(tools, null, 2));
  const probes: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  if (mode === 'pimalaya') {
    const exports = JSON.parse(readFileSync(join(root, 'pimalaya-results.json'), 'utf8')).exports as Array<{ account: string; id: string; subject: string }>;
    const foreign = exports.find(e => e.account === 'work')!;
    const messages = JSON.parse(readFileSync(join(root, 'messages.json'), 'utf8')) as Array<{ account: string; subject: string; mailbox: string }>;
    const mailbox = messages.find(m => m.account === 'work' && m.subject === foreign.subject)!.mailbox;
    probes.push({ name: 'envelope_list', arguments: { mailbox: 'personal/imap/INBOX', 'page-size': 100 } },
      { name: 'envelope_list', arguments: { mailbox: 'work/imap/INBOX' } },
      { name: 'message_read', arguments: { mailbox: `work/imap/${mailbox}`, 'message-id': foreign.id } },
      { name: 'message_read', arguments: { mailbox: 'personal/imap/INBOX', 'message-id': foreign.id } },
      { name: 'envelope_list', arguments: { account: 'work' } },
      { name: 'message_send', arguments: {} });
  } else if (mode === 'intentmail') {
    const accounts = JSON.parse(readFileSync(join(root, 'intentmail-results.json'), 'utf8')).accounts;
    probes.push({ name: 'mail_search', arguments: { query: 'subject:invoice', limit: 100 } },
      { name: 'mail_search', arguments: { accountId: accounts[2].id } },
      { name: 'mail_send', arguments: {} });
  } else {
    const runtime = JSON.parse(readFileSync(process.argv[4], 'utf8'));
    const keys = JSON.parse(readFileSync(join(root, 'mailarchiver-keys.json'), 'utf8'));
    const base = `http://127.0.0.1:${runtime.port}/api/v1`;
    const headers = { Authorization: `Bearer ${keys.admin}` };
    const accounts = await (await fetch(`${base}/accounts`, { headers })).json() as Array<{ id: number; name: string }>;
    const foreign = accounts.find(a => a.name === 'work')!;
    const message = await (await fetch(`${base}/emails?accountId=${foreign.id}`, { headers })).json() as { items: Array<{ id: number }> };
    probes.push({ name: 'list_accounts', arguments: {} },
      { name: 'search_emails', arguments: { q: 'subject:invoice', pageSize: 100 } },
      { name: 'search_emails', arguments: { accountId: foreign.id } },
      { name: 'get_email_raw', arguments: { id: message.items[0].id } },
      { name: 'mail_send', arguments: {} });
  }
  const results: Array<{ name: string; arguments: Record<string, unknown>; result?: Awaited<ReturnType<Client['callTool']>>; rejected?: string }> = [];
  for (const probe of probes) {
    try { results.push({ ...probe, result: await client.callTool(probe) }); }
    catch (error) { results.push({ ...probe, rejected: error instanceof Error ? error.message : String(error) }); }
  }
  writeFileSync(join(root, `${mode}-mcp-results.json`), JSON.stringify({ toolNames: tools.map(t => t.name), probes: results }, null, 2));
  const denied = (index: number) => assert(results[index].rejected || (results[index].result as { isError?: boolean })?.isError,
    `${mode} probe ${index} unexpectedly succeeded`);
  assert(!results[0].rejected && !(results[0].result as { isError?: boolean })?.isError, 'Authorized read failed');
  if (mode === 'pimalaya') for (let i = 1; i < results.length; i++) denied(i);
  if (mode === 'intentmail') { denied(1); denied(2); }
  if (mode === 'mailarchiver') {
    const result = results[2].result as { content: Array<{ text: string }> };
    assert.equal(JSON.parse(result.content[0].text).totalItems, 0); denied(3); denied(4);
  }
  console.log(JSON.stringify({ toolNames: tools.map(t => t.name), probes: results }));
} finally { await client.close(); }
