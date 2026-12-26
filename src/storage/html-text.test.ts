import { afterAll, beforeAll, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'intentmail-html-text-')); const oldMask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const { htmlToSearchText } = await import('./html-text.js');
const { initDatabase, closeDatabase, getDatabase } = await import('./database.js');
const { runMigrations } = await import('./migrations.js');
const { upsertEmail, searchEmails, rebuildHtmlText } = await import('./services/email-storage.js');
const { issueAccessGrant, withAccessToken } = await import('../security/access.js');
beforeAll(async () => {
  await initDatabase(); runMigrations();
  getDatabase().exec("INSERT INTO accounts(id,provider,backend,email) VALUES (1,'imap','imap','a@example.invalid'),(2,'imap','imap','b@example.invalid')");
});
afterAll(() => { closeDatabase(); process.umask(oldMask); rmSync(root, { recursive: true, force: true }); });
const message = (id: string, bodyHtml: string | undefined, bodyText?: string, accountId = 1) => upsertEmail({ accountId, providerMessageId: id,
  from: { address: 'sender@example.invalid' }, to: [], subject: 'fixture', date: '2026-01-01T00:00:00Z', bodyHtml, bodyText });

it('keeps visible words apart and drops markup, scripts, styles and invisible padding', () => {
  expect(htmlToSearchText('<head><title>T</title><style>.a{}</style></head><table><tr><td>Total</td><td>$42 &amp; tax</td></tr></table><script>bad()</script><p>caf&eacute;&nbsp;&#847;&zwnj; &lt;b&gt;</p>'))
    .toBe('Total $42 & tax café <b>');
  for (const empty of [undefined, '', '<img src="https://example.invalid/x.png">']) expect(htmlToSearchText(empty)).toBeUndefined();
});
it('indexes a new HTML-only message and leaves a real text part alone', () => {
  const html = message('new-html', '<p>quarterly zebra report</p>');
  expect(searchEmails({ query: 'zebra' }).items.map(row => row.id)).toEqual([html.id]);
  expect(html.snippet).toBe('quarterly zebra report');
  expect(message('both', '<p>giraffe</p>', 'plain part').bodyText).toBe('plain part');
  expect(searchEmails({ query: 'giraffe' }).items).toHaveLength(0);
});
it('repairs stored messages only for an authorized account and can be rerun', async () => {
  const db = getDatabase(); const old = message('old', '<p>walrus invoice</p>'); const image = message('image', '<img src="x">');
  const other = message('other', '<p>walrus elsewhere</p>', undefined, 2);
  db.prepare("UPDATE emails SET body_text=NULL,snippet=NULL WHERE id IN (?,?)").run(old.id, other.id);
  db.prepare("INSERT INTO message_embeddings(email_id,model_digest,vector) VALUES(?,?,?)").run(old.id, 'd'.repeat(64), Buffer.alloc(1536));
  const reader = issueAccessGrant({ label: 'reader', accountIds: [1] });
  await expect(withAccessToken(reader.token, () => rebuildHtmlText(1))).rejects.toThrow('Access denied');
  const sync = issueAccessGrant({ label: 'sync', accountIds: [1], capabilities: ['read', 'sync'] });
  await expect( withAccessToken(sync.token, () => rebuildHtmlText(2))).rejects.toThrow('Access denied');
  expect(await withAccessToken(sync.token, () => rebuildHtmlText(1))).toEqual({ accountId: 1, updated: 1, withoutText: 1 });
  expect(await withAccessToken(sync.token, () => rebuildHtmlText(1))).toEqual({ accountId: 1, updated: 0, withoutText: 1 });
  expect(searchEmails({ query: 'walrus' }).items.map(row => row.id)).toEqual([old.id]);
  expect(db.prepare('SELECT 1 FROM message_embeddings WHERE email_id=?').get(old.id)).toBeUndefined();
  expect(image.bodyText).toBeUndefined();
});
