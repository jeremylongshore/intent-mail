/** Synthetic-only browser qualification of the actual web bundle and authenticated API. */
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { HOSTILE_HTML, HOSTILE_INSTRUCTION, HOSTILE_TERMINAL } from '../fixtures/hostile-mail.js';

const root = mkdtempSync(join(tmpdir(), 'intentmail-browser-security-'));
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const { initDatabase, getDatabase, closeDatabase } = await import('../../src/storage/database.js');
const { runMigrations } = await import('../../src/storage/migrations.js');
const { issueAccessGrant } = await import('../../src/security/access.js');
const { mailDraftTool } = await import('../../src/mcp/tools/mail-draft.js');
const { approveFixtureAccount } = await import('../helpers/account-permissions.js');
const { readContentPolicy, writeContentPolicy } = await import('../../src/security/content-policy.js');
const { createApiServer } = await import('../../src/web/server/api-server.js');
await initDatabase(); runMigrations();
const db = getDatabase();
db.exec(`INSERT INTO accounts(id,provider,backend,email) VALUES(1,'imap','imap','fixture@example.invalid'),(2,'imap','imap','other@example.invalid');
  INSERT INTO emails(id,account_id,provider_message_id,thread_id,from_address,to_addresses,subject,date) VALUES
  (11,1,'safe','thread','fixture@example.invalid','[]','Security fixture','2026-12-08'),
  (12,1,'stale','stale-thread','fixture@example.invalid','[]','Stale synthetic message','2026-12-08'),
  (21,2,'other','other','other@example.invalid','[]','Forbidden','2026-12-08');`);
db.prepare('UPDATE emails SET body_html=?,body_text=? WHERE id=11').run(HOSTILE_HTML, HOSTILE_INSTRUCTION + HOSTILE_TERMINAL);
db.prepare('INSERT INTO attachments(id,email_id,provider_attachment_id,filename,mime_type,size_bytes) VALUES(1,11,?,?,?,7)')
  .run('../../operator-secret', '../../operator-secret' + HOSTILE_TERMINAL + '.html', 'text/html');
db.prepare('INSERT INTO mail_folders(account_id,folder_id,display_name,role,selected) VALUES(1,?,?,?,1)')
  .run('inbox', 'Inbox', 'inbox');
db.prepare('INSERT INTO message_sources(account_id,folder_id,epoch,remote_id,email_id,present) VALUES(1,\'inbox\',\'fixture\',\'safe\',11,1)').run();
db.prepare('INSERT INTO message_sources(account_id,folder_id,epoch,remote_id,email_id,present) VALUES(1,\'inbox\',\'fixture\',\'stale\',12,1)').run();
approveFixtureAccount(1);
writeContentPolicy(1, { ...readContentPolicy(1), externalClients: ['http'] });
const { token } = issueAccessGrant({ label: 'synthetic browser read-only', accountIds: [1], capabilities: ['read'] });
const { token: draftToken } = issueAccessGrant({ label: 'synthetic browser draft preview', accountIds: [1], capabilities: ['read', 'draft', 'ai'] });
mailDraftTool.handler = async () => ({ content: [{ type: 'text', text: JSON.stringify({ success: true,
  draft: { body: 'Synthetic reply for review only.', suggestedSubject: 'Re: Security fixture', confidence: 0.91, suggestions: [] } }) }] });
const assets = resolve('dist/web');
const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml' };
let api: ReturnType<typeof createApiServer>;
const server = createServer((req, res) => {
  if (req.url === '/__fixture/stale' && req.method === 'POST') {
    db.prepare('DELETE FROM attachments WHERE email_id=12').run();
    db.prepare('DELETE FROM message_sources WHERE email_id=12').run();
    db.prepare('DELETE FROM emails WHERE id=12').run();
    res.writeHead(204); res.end(); return;
  }
  if (req.url?.startsWith('/api/')) { api.emit('request', req, res); return; }
  try {
    const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
    const file = resolve(assets, '.' + (pathname === '/' ? '/index.html' : pathname));
    if (!file.startsWith(assets + sep)) { res.writeHead(403); res.end(); return; }
    res.setHeader('Content-Type', types[extname(file)] ?? 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.end(readFileSync(file));
  } catch { res.writeHead(404); res.end(); }
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
if (!address || typeof address === 'string') throw new Error('Missing fixture port');
const origin = `http://127.0.0.1:${address.port}`;
api = createApiServer({ corsOrigin: origin });
// The private stdout pipe is consumed by the test; never print real credentials.
process.stdout.write(JSON.stringify({ origin, token, draftToken }) + '\n');
process.once('SIGTERM', () => {
  server.closeAllConnections();
  server.close(() => { closeDatabase(); rmSync(root, { recursive: true, force: true }); });
});
