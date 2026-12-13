import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const root = mkdtempSync(join(tmpdir(), 'intentmail-http-auth-'));
const oldMask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const { initDatabase, getDatabase, closeDatabase } = await import('../../storage/database.js');
const { runMigrations } = await import('../../storage/migrations.js');
const { issueAccessGrant, revokeAccessGrant, withAccessToken, CAPABILITIES } = await import('../../security/access.js');
const { createApiServer, startApiServer } = await import('./api-server.js');
const { route } = await import('./router.js');
const { writeContentPolicy } = await import('../../security/content-policy.js');
let server: Server;
let port: number;
let token: string;
let owner: string;
const outbound = vi.fn(() => Promise.reject(new Error('Unexpected provider call')));
const endpoints = [['GET', '/api/health'], ['GET', '/api/accounts'], ['GET', '/api/folders'], ['GET', '/api/messages'], ['GET', '/api/digest'],
  ['GET', '/api/contexts'], ['POST', '/api/action'], ['POST', '/api/draft'], ['POST', '/api/send']] as const;

beforeAll(async () => {
  vi.stubGlobal('fetch', outbound);
  await initDatabase(); runMigrations();
  getDatabase().exec(`INSERT INTO accounts (id, provider, backend, email) VALUES
    (1, 'imap', 'imap', 'allowed@example.invalid'), (2, 'imap', 'imap', 'forbidden@example.invalid');
    INSERT INTO emails (id, account_id, provider_message_id, from_address, to_addresses, subject, body_text, date) VALUES
    (11, 1, 'one', 'allowed@example.invalid', '[]', 'allowed message', 'fixture', '2026-01-01'),
    (21, 2, 'two', 'forbidden@example.invalid', '[]', 'forbidden message', 'fixture', '2026-12-01');`);
  getDatabase().prepare('INSERT INTO mail_folders(account_id,folder_id,display_name,role,selected) VALUES(1,?,?,?,1)')
    .run('inbox', 'Inbox', 'inbox');
  for (const id of [1, 2]) writeContentPolicy(id, { externalClients: ['http'] });
  token = issueAccessGrant({ label: 'web reader', accountIds: [1] }).token;
  owner = issueAccessGrant({ label: 'web owner', accountIds: [1], capabilities: [...CAPABILITIES] }).token;
  server = createApiServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  closeDatabase(); process.umask(oldMask); vi.unstubAllGlobals(); rmSync(root, { recursive: true, force: true });
});
function request(method: string, path: string, options: { token?: string; body?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; body: unknown; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, method, path, headers: {
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...options.headers,
    } }, res => {
      const chunks: Buffer[] = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null, headers: res.headers });
      });
    });
    req.on('error', reject); req.end(options.body);
  });
}

describe('HTTP authorization at transport and direct-router boundaries', () => {
  for (const [method, path] of endpoints) {
    it(`${method} ${path} denies missing credentials and direct router bypass`, async () => {
      expect((await request(method, path, { body: method === 'POST' ? '{}' : undefined })).status).toBe(401);
      await expect(route({ method, path, query: {}, body: {} })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    });
  }
  it('returns only authorized accounts and messages with non-cacheable responses', async () => {
    const accounts = await request('GET', '/api/accounts', { token });
    expect(accounts.status).toBe(200); expect(accounts.headers['cache-control']).toBe('no-store');
    expect(JSON.stringify(accounts.body)).toContain('allowed@example.invalid'); expect(JSON.stringify(accounts.body)).not.toContain('forbidden');
    const messages = await request('GET', '/api/messages', { token });
    expect(messages.status).toBe(200); expect(messages.body).toMatchObject({ total: 1, emails: [{ id: 11 }] });
    expect((await request('GET', '/api/messages?accountId=2', { token })).status).toBe(401);
  });
  it('denies write, draft, send, AI and context capabilities for read-only credentials', async () => {
    for (const [method, path] of endpoints.filter(([, path]) => ['/api/digest', '/api/contexts', '/api/action', '/api/draft', '/api/send'].includes(path))) {
      const result = await request(method, path, { token, body: method === 'POST' ? JSON.stringify({ emailId: 11, op: 'archive', accountId: 1 }) : undefined });
      expect(result.status).toBe(401);
    }
    expect(outbound).not.toHaveBeenCalled();
  });
  it('lists only locally observed folders through the read-scoped API without provider calls', async () => {
    const result = await request('GET', '/api/folders?accountId=1', { token });
    expect(result.status).toBe(200); expect(result.body).toEqual({ folders: [{ id: 'inbox', name: 'Inbox', role: 'inbox' }] });
    expect((await request('GET', '/api/folders?accountId=2', { token })).status).toBe(401);
    expect(outbound).not.toHaveBeenCalled();
  });
  it('blocks forbidden resources before the real handler can cause provider effects', async () => {
    expect((await request('POST', '/api/action', { token: owner, body: JSON.stringify({ emailId: 21, op: 'archive' }) })).status).toBe(401);
    expect((await request('POST', '/api/send', { token: owner, body: JSON.stringify({ accountId: 2 }) })).status).toBe(401);
    await expect(withAccessToken(owner, () => route({ method: 'POST', path: '/api/draft', query: {}, body: { emailId: 21, mode: 'quick_reply' } }))).rejects.toThrow('Access denied');
    expect(outbound).not.toHaveBeenCalled();
  });
  it('requires explicit HTTP disclosure independently of a valid credential and revokes immediately', async () => {
    writeContentPolicy(1, {});
    try {
      const denied = await request('GET', '/api/messages', { token });
      expect(denied.status).toBe(403); expect(JSON.stringify(denied.body)).not.toContain('allowed message');
      // Owner's local direct calls are still available under the same capability grant.
      expect((await withAccessToken(token, () => route({ method: 'GET', path: '/api/messages', query: {} }))).status).toBe(200);
      const broad = issueAccessGrant({ label: 'mixed HTTP fixture', accountIds: [1, 2] });
      expect((await request('GET', '/api/messages?accountId=2', { token: broad.token })).status).toBe(403);
      expect(outbound).not.toHaveBeenCalled();
    } finally { writeContentPolicy(1, { externalClients: ['http'] }); }
    expect((await request('GET', '/api/messages', { token })).status).toBe(200);
  });
  it('honors revocation on the next request without restarting the server', async () => {
    const grant = issueAccessGrant({ label: 'revocable web client', accountIds: [1] });
    expect((await request('GET', '/api/health', { token: grant.token })).status).toBe(200);
    revokeAccessGrant(grant.grant.id);
    const result = await request('GET', '/api/health', { token: grant.token });
    expect(result.status).toBe(401); expect(result.body).toEqual({ error: 'Access denied' });
    expect(JSON.stringify(result)).not.toContain(grant.token);
  });
  it('requires exact origins and rejects ambient-cookie and form submissions', async () => {
    expect((await request('GET', '/api/accounts', { token, headers: { Origin: 'https://evil.example.invalid' } })).status).toBe(403);
    expect((await request('GET', '/api/accounts', { token, headers: { Origin: 'null' } })).status).toBe(403);
    expect((await request('GET', '/api/accounts', { headers: { Cookie: `token=${token}` } })).status).toBe(401);
    expect((await request('POST', '/api/action', { token: owner, body: 'emailId=11', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })).status).toBe(415);
    const result = await request('GET', '/api/health', { token, headers: { Origin: 'http://localhost:3000' } });
    expect(result.status).toBe(200); expect(result.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(result.headers['access-control-allow-credentials']).toBeUndefined();
  });
  it('allows only bounded explicit CORS preflight and rejects rebinding hosts', async () => {
    expect((await request('OPTIONS', '/api/action', { headers: { Origin: 'http://localhost:3000', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' } })).status).toBe(204);
    expect((await request('OPTIONS', '/api/action', { headers: { Origin: 'https://evil.example.invalid', 'Access-Control-Request-Method': 'POST' } })).status).toBe(403);
    expect((await request('GET', '/api/health', { token, headers: { Host: 'evil.example.invalid' } })).status).toBe(403);
  });
  it('bounds bodies and URL parameters without returning raw exceptions', async () => {
    expect((await request('POST', '/api/action', { token: owner, body: '{' })).status).toBe(400);
    expect((await request('POST', '/api/action', { token: owner, body: '{}', headers: { 'Content-Length': '1048577' } })).status).toBe(413);
    expect((await request('POST', '/api/action', { token: owner, body: 'x'.repeat(1_048_577) })).status).toBe(413);
    expect((await request('GET', '/api/messages?accountId=1&accountId=2', { token })).status).toBe(400);
    const unknown = await request('GET', '/unknown-private-path', { token });
    expect(unknown.status).toBe(404); expect(JSON.stringify(unknown.body)).not.toContain('unknown-private-path');
  });
  it('refuses non-loopback startup and wildcard origins before any listener opens', async () => {
    expect(() => createApiServer({ host: '0.0.0.0' })).toThrow('transport protection');
    await expect(startApiServer({ host: '192.0.2.1' })).rejects.toThrow('transport protection');
    expect(() => createApiServer({ corsOrigin: '*' })).toThrow();
    expect(server.headersTimeout).toBe(10_000); expect(server.requestTimeout).toBe(15_000);
  });
  it('validates shared filters and continues an immutable snapshot over authenticated HTTP', async () => {
    const db = getDatabase();
    db.exec(`INSERT INTO emails(id,account_id,provider_message_id,from_address,to_addresses,subject,date,flags,labels,has_attachments)
      VALUES(31,1,'http-page','allowed@example.invalid','[]','pagination fixture','2026-01-02','FLAGGED','["work"]',1)`);
    const grant = issueAccessGrant({ label: 'HTTP query fixture', accountIds: [1] });
    const first = await request('GET', '/api/messages?limit=1', { token: grant.token });
    expect(first.status).toBe(200); expect(first.body).toMatchObject({ total: 2, emails: [{ id: 31 }] });
    const cursor = (first.body as { nextCursor: string }).nextCursor;
    db.exec("UPDATE emails SET subject='changed later' WHERE id=11");
    const next = await request('GET', `/api/messages?cursor=${cursor}`, { token: grant.token });
    expect(next.status).toBe(200); expect(next.body).toMatchObject({ total: 2, emails: [{ id: 11, subject: 'allowed message' }], hasMore: false });
    const filtered = await request('GET', '/api/messages?flags=FLAGGED&labels=work&hasAttachments=true&from=allowed%40example.invalid', { token: grant.token });
    expect(filtered.body).toMatchObject({ total: 1, emails: [{ id: 31 }] });
    for (const path of ['/api/messages?query=unknown%3Asecret', `/api/messages?cursor=${cursor}&query=fixture`, '/api/messages?hasAttachments=maybe']) {
      const bad = await request('GET', path, { token: grant.token }); expect(bad.status).toBe(400);
      expect(JSON.stringify(bad.body)).not.toContain('secret');
    }
    expect((await request('GET', `/api/messages?cursor=${cursor}`, { token })).status).toBe(400);
    expect(outbound).not.toHaveBeenCalled();
    revokeAccessGrant(grant.grant.id); db.exec('DELETE FROM emails WHERE id=31');
  });
  it('limits requests per credential while other credentials remain usable', async () => {
    const grant = issueAccessGrant({ label: 'rate fixture', accountIds: [1] });
    for (let i = 0; i < 120; i++) expect((await request('GET', '/api/health', { token: grant.token })).status).toBe(200);
    const result = await request('GET', '/api/health', { token: grant.token });
    expect(result.status).toBe(429); expect(result.headers['retry-after']).toBe('60');
    expect((await request('GET', '/api/health', { token })).status).toBe(200);
  }, 20_000);
});
