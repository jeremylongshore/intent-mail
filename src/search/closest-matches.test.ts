import { afterAll, beforeAll, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'intentmail-closest-')); const oldMask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const { initDatabase, closeDatabase, getDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { issueAccessGrant, withAccessToken } = await import('../security/access.js');
const { closestMatches } = await import('./closest-matches.js');
const { mailSearchTool } = await import('../mcp/tools/mail-search.js');
let token: string;
beforeAll(async () => {
  await initDatabase(); runMigrations(); const db = getDatabase();
  db.exec("INSERT INTO accounts(id,provider,backend,email) VALUES (1,'imap','imap','a@example.invalid'),(2,'imap','imap','b@example.invalid')");
  const add = db.prepare("INSERT INTO emails(id,account_id,provider_message_id,from_address,from_name,to_addresses,subject,body_text,date) VALUES(?,?,?,?,?,'[]',?,?,?)");
  add.run(1, 1, 'a', 'billing@acme.invalid', 'Acme Billing', 'Hosting renewal', 'Your walrus plan renews soon', '2026-01-01');
  add.run(2, 1, 'b', 'news@other.invalid', 'Other News', 'Weekly digest', 'A renewal of interest in penguins', '2026-06-01');
  add.run(3, 2, 'c', 'billing@acme.invalid', 'Acme Billing', 'Hosting renewal walrus', 'Different account', '2026-01-01');
  token = issueAccessGrant({ label: 'closest', accountIds: [1] }).token;
});
afterAll(() => { closeDatabase(); process.umask(oldMask); rmSync(root, { recursive: true, force: true }); });
const find = (input: Parameters<typeof closestMatches>[0]) => withAccessToken(token, () => closestMatches(input).map(hit => hit.id));

it('ranks looser matches inside the authorized account', async () => {
  expect(await find({ query: 'hosting renewal walrus invoice' })).toEqual([1, 2]);
  await expect(find({ query: 'hosting', accountId: 2 })).rejects.toThrow('Access denied');
});
it('accepts a sender name in either form and keeps every other filter', async () => {
  expect(await find({ query: 'from:acme missingword renewal' })).toEqual([1]);
  expect(await find({ from: 'acme' })).toEqual([1]);
  expect(await find({ query: 'renewal missingword -penguins' })).toEqual([1]);
  expect(await find({ query: 'renewal missingword after:2026-03-01' })).toEqual([2]);
  expect(await find({ query: 'renewal missingword from:billing@acme.invalid' })).toEqual([1]);
  expect(await find({ query: '(hosting OR nothing) (penguins from:billing@acme.invalid)' })).toEqual([]);
});
it('suggests nothing for pages, common words or wildcards', async () => {
  expect(await find({ query: 'renewal', offset: 5 })).toEqual([]); expect(await find({ query: 'the and of' })).toEqual([]);
  expect(await find({ from: '%' })).toEqual([]);
});
it('adds suggestions to the tool only when the exact search is empty', async () => {
  const call = async (query: string) => JSON.parse((await withAccessToken(token, () => mailSearchTool.handler({ query })) as { content: Array<{ text: string }> }).content[0].text);
  const empty = await call('hosting walrus invoice');
  expect(empty).toMatchObject({ emails: [], total: 0 }); expect(empty.closestMatches[0]).toMatchObject({ id: 1, subject: 'Hosting renewal' });
  const exact = await call('hosting walrus'); expect(exact.total).toBe(1); expect(exact).not.toHaveProperty('closestMatches');
});
