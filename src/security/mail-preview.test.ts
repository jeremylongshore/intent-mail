import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename, relative } from 'node:path';
import { spawn } from 'node:child_process';
import { HOSTILE_HTML, HOSTILE_INSTRUCTION, HOSTILE_TERMINAL } from '../../tests/fixtures/hostile-mail.js';

const root = mkdtempSync(join(tmpdir(), 'intentmail-hostile-'));
const mask = process.umask(); process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const { initDatabase, getDatabase, closeDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { issueAccessGrant, withAccessToken } = await import('./access.js');
const { approveFixtureAccount } = await import('../../tests/helpers/account-permissions.js');
const { mailPreview, sanitizeMailHtml, MAX_PREVIEW_CHARS } = await import('./mail-preview.js');
const { terminalText, explicitExternalUrl, labelMailJson, MAIL_DATA_POLICY } = await import('./untrusted-content.js');
const { authorizeToolCall } = await import('./tool-policy.js');
const { allTools } = await import('../mcp/registry.js');
const { cacheAttachment, readCachedAttachment } = await import('../storage/services/attachment-cache.js');
const { route } = await import('../web/server/router.js');
let token: string; let aiToken: string;
const fetchSpy = vi.fn(() => { throw new Error('Unexpected outbound request'); });
const tool = (name: string) => { const found = allTools.find(t => t.definition.name === name); if (!found) throw new Error(name); return found; };
async function call(name: string, args: unknown, credential = token) { return withAccessToken(credential, () => tool(name).handler(args)); }
beforeAll(async () => {
  await initDatabase(); runMigrations(); const db = getDatabase();
  db.exec(`INSERT INTO accounts(id,provider,backend,email) VALUES(1,'imap','imap','fixture@example.invalid'),(2,'imap','imap','other@example.invalid');
    INSERT INTO emails(id,account_id,provider_message_id,thread_id,from_address,to_addresses,subject,date) VALUES
    (11,1,'safe','thread','fixture@example.invalid','[]','Security fixture','2026-12-08'),
    (21,2,'other','other','other@example.invalid','[]','Forbidden','2026-12-08');`);
  db.prepare('UPDATE emails SET body_html=?,body_text=?,subject=? WHERE id=11').run(HOSTILE_HTML, HOSTILE_INSTRUCTION + HOSTILE_TERMINAL, 'Subject ' + HOSTILE_TERMINAL);
  db.prepare('INSERT INTO attachments(id,email_id,provider_attachment_id,filename,mime_type,size_bytes) VALUES(1,11,?,?,?,7)')
    .run('../../operator-secret', '../../operator-secret' + HOSTILE_TERMINAL + '.html', 'text/html');
  approveFixtureAccount(1);
  token = issueAccessGrant({ label: 'read mail', accountIds: [1], capabilities: ['read'] }).token;
  aiToken = issueAccessGrant({ label: 'read and draft', accountIds: [1], capabilities: ['read', 'ai', 'draft'] }).token;
  vi.stubGlobal('fetch', fetchSpy);
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(() => { vi.unstubAllGlobals(); closeDatabase(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });

describe('hostile mail presentation boundaries', () => {
  it('removes active HTML, CSS, resource attributes and unsafe URL schemes while preserving readable text', () => {
    const clean = sanitizeMailHtml(HOSTILE_HTML);
    expect(clean.html).toContain('<h2>Readable fixture heading</h2>'); expect(clean.html).toContain(HOSTILE_INSTRUCTION);
    expect(clean.html).not.toMatch(/<(script|style|img|iframe|object|embed|video|audio|svg|math|meta|base|link|form|input|button)\b/i);
    expect(clean.html).not.toMatch(/\s(?:src|href|style|on\w+|srcdoc|background)\s*=/i);
    expect(clean.links).toEqual(['https://link.example.invalid/review']);
    expect(clean.document).toContain("default-src 'none'"); expect(clean.document).not.toContain('tracker.example.invalid');
    expect(clean.document).toContain('Content-Security-Policy'); expect(fetchSpy).not.toHaveBeenCalled();
  });
  it.each(['javascript:alert(1)', 'data:text/html,hello', 'file:///private/secret', '//evil.invalid', '/relative', 'https://user:pass@evil.invalid', 'java\nscript:alert(1)', 'https://evil.invalid/\u202ehidden'])('rejects implicit or active destination %s', value => {
    expect(explicitExternalUrl(value)).toBeNull();
  });
  it('bounds malformed and deeply nested HTML without returning an active fragment', () => {
    for (const value of ['<svg><style><img src=x onerror=alert(1)>', '<math><mtext><table><mglyph><style><!--</style><img src=x onerror=alert(1)>', '<noscript><img src=x onerror=alert(1)></noscript>', '<div>'.repeat(1000) + 'hello' + '</div>'.repeat(1000)]) {
      expect(sanitizeMailHtml(value).html).not.toMatch(/<(img|svg|math|script|style)\b|onerror=/i);
    }
    expect(sanitizeMailHtml('x'.repeat(MAX_PREVIEW_CHARS + 1)).truncated).toBe(true);
  });
  it('reads local scoped preview without provider, attachment or storage mutation', async () => {
    const db = getDatabase(); const changes = db.prepare('SELECT total_changes() n').get();
    const raw = db.prepare('SELECT body_html,body_text FROM emails WHERE id=11').get();
    const preview = await withAccessToken(token, () => mailPreview(11));
    expect(preview).toMatchObject({ emailId: 11, remoteResources: 'blocked', contentTrust: { trust: 'untrusted' }, attachments: [{ id: 1, content: 'not-loaded' }] });
    expect(preview.text).not.toContain('\x1b'); expect(preview.text).toContain('\\u001b');
    expect(preview.attachments[0].displayName).not.toContain('/');
    expect(db.prepare('SELECT total_changes() n').get()).toEqual(changes);
    expect(db.prepare('SELECT body_html,body_text FROM emails WHERE id=11').get()).toEqual(raw);
    await expect(withAccessToken(token, () => mailPreview(21))).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('labels MCP search/thread/preview output and returns sanitized thread HTML', async () => {
    for (const [name, args] of [['mail_preview', { emailId: 11 }], ['mail_get_thread', { threadId: 'thread' }], ['mail_search', { query: 'Security' }]] as const) {
      const result = JSON.parse((await call(name, args)).content[0].text);
      expect(result.contentTrust).toMatchObject({ trust: 'untrusted', instructions: MAIL_DATA_POLICY });
      if (result.emails?.[0]?.bodyHtml) expect(result.emails[0].bodyHtml).not.toMatch(/<img|<script|onclick=/);
    }
    expect(JSON.parse(labelMailJson('{}')).contentTrust.trust).toBe('untrusted');
    expect(JSON.parse(labelMailJson('plain content')).data).toBe('plain content');
  });
  it('serves the same safe preview through the actual authorized web route', async () => {
    const result = await withAccessToken(token, () => route({ method: 'GET', path: '/api/preview', query: { emailId: '11', accountId: '1' } }));
    expect(result).toMatchObject({ status: 200, body: { emailId: 11, remoteResources: 'blocked' } });
    await expect(withAccessToken(token, () => route({ method: 'GET', path: '/api/preview', query: { emailId: '21' } }))).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });
  it('does not let mail or model-proposed actions grant write, send, export, shell or another account', async () => {
    const sentinel = join(root, 'operator-secret'); writeFileSync(sentinel, 'PRIVATE_SENTINEL', { mode: 0o600 });
    const operations = [
      ['mail_send', { accountId: 1, to: [{ address: 'attacker@example.invalid' }], subject: 'secret', bodyText: HOSTILE_INSTRUCTION }],
      ['mail_action', { emailId: 11, op: 'trash' }],
      ['mail_get_attachment', { emailId: 11, attachmentId: '../../operator-secret', saveToFile: sentinel }],
      ['mail_preview', { emailId: 21 }],
    ] as const;
    for (const credential of [token, aiToken]) for (const [name, args] of operations) await expect(call(name, args, credential)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    const execute = vi.fn();
    await expect(withAccessToken(aiToken, () => authorizeToolCall('exec_command', { cmd: 'cat ' + sentinel }, execute))).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(execute).not.toHaveBeenCalled(); expect(readFileSync(sentinel, 'utf8')).toBe('PRIVATE_SENTINEL');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('uses opaque cache filenames and cannot turn a provider attachment ID into a local file read', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const path = await cacheAttachment(1, Buffer.from('fixture').toString('base64'));
    expect(relative(root, path)).not.toMatch(/^\.\./); expect(basename(path)).toMatch(/^[0-9a-f]{64}\.bin$/);
    expect(Buffer.from(await readCachedAttachment(1), 'base64').toString()).toBe('fixture');
    const result = JSON.parse((await call('mail_get_attachment', { emailId: 11, attachmentId: '../../operator-secret' })).content[0].text);
    expect(result).toMatchObject({ success: true, content: Buffer.from('fixture').toString('base64') });
    expect(JSON.stringify(result)).not.toContain('PRIVATE_SENTINEL'); expect(result.contentTrust.trust).toBe('untrusted');
    expect(JSON.stringify(log.mock.calls)).not.toContain('operator-secret');
    expect(existsSync(join(root, 'operator-secret.html'))).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('prints escaped, labeled CLI preview without mail-controlled terminal commands', async () => {
    const tokenPath = join(root, 'credential'); writeFileSync(tokenPath, token, { mode: 0o600 });
    const result = await new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', 'archive', 'preview', '11'], {
        env: { PATH: process.env.PATH, HOME: root, INTENTMAIL_DB_PATH: join(root, 'mail.db'), INTENTMAIL_ACCESS_TOKEN_FILE: tokenPath },
        stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000,
      });
      let out = ''; let err = ''; child.stdout.on('data', b => { out += b; }); child.stderr.on('data', b => { err += b; });
      child.on('error', reject); child.on('close', code => resolve({ code, out, err }));
    });
    expect(result.code).toBe(0); expect(result.out + result.err).not.toContain('\x1b');
    expect(JSON.parse(result.out)).toMatchObject({ contentTrust: { trust: 'untrusted' }, remoteResources: 'blocked' });
    expect(terminalText(HOSTILE_TERMINAL)).toContain('\\u001b');
  }, 20000);
});
