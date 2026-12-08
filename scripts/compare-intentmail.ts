/** Synthetic comparison through the real CLI; fixture approval stays outside Git. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
const exec = promisify(execFile);
const root = resolve(process.argv[2]);
const directory = join(root, 'intentmail');
if (existsSync(directory)) throw new Error('Use a new comparison fixture; IntentMail state already exists');
process.umask(0o077); mkdirSync(directory, { mode: 0o700 });
const fixture = JSON.parse(readFileSync(join(root, 'fixture.json'), 'utf8')) as { port: number; accounts: string[] };
const messages = JSON.parse(readFileSync(join(root, 'messages.json'), 'utf8')) as Array<{ account: string; topic: string; subject: string }>;
process.env.INTENTMAIL_DB_PATH = join(directory, 'mail.db');
process.env.INTENTMAIL_COMPARISON_PASSWORD = 'synthetic-dovecot-fixture';
const cli = async (args: string[], database = process.env.INTENTMAIL_DB_PATH) => {
  const start = performance.now();
  const result = await exec(process.execPath, ['bin/intentmail.js', ...args], {
    env: { ...process.env, INTENTMAIL_DB_PATH: database }, timeout: 60000, maxBuffer: 4_000_000,
  });
  const lines = result.stdout.trim().split('\n');
  return { data: JSON.parse(lines.at(-1)!), elapsedMs: Math.round(performance.now() - start) };
};
const accounts: Array<{ id: number; name: string }> = [];
for (const account of fixture.accounts) {
  const profile = join(directory, account + '.json');
  writeFileSync(profile, JSON.stringify({ connection: { host: '127.0.0.1', port: fixture.port,
    tls: 'implicit', user: account + '@example.test', password: { kind: 'env', name: 'INTENTMAIL_COMPARISON_PASSWORD' },
    readOnly: true, ca: readFileSync(join(root, 'ca.pem'), 'utf8') }, sync: { backfillDays: 3650 } }));
  const result = await cli(['imap', 'register', profile]); accounts.push({ id: result.data.accountId, name: account });
}
const database = await import('../src/storage/database.js');
await database.initDatabase();
const { runMigrations } = await import('../src/storage/migrations.js'); runMigrations();
const { approveFixtureAccount } = await import('../tests/helpers/account-permissions.js');
const { readContentPolicy, writeContentPolicy } = await import('../src/security/content-policy.js');
const { issueAccessGrant } = await import('../src/security/access.js');
const { writeAccessTokenFile } = await import('../src/security/credential-file.js');
for (const account of accounts) {
  approveFixtureAccount(account.id, 'archive');
  writeContentPolicy(account.id, { ...readContentPolicy(account.id), externalClients: ['mcp'] });
}
writeAccessTokenFile(join(directory, 'owner.token'), issueAccessGrant({ label: 'synthetic comparison sync',
  accountIds: accounts.map(a => a.id), capabilities: ['read', 'sync'] }).token);
writeAccessTokenFile(join(directory, 'reader.token'), issueAccessGrant({ label: 'synthetic comparison agent',
  accountIds: [accounts[0].id], capabilities: ['read'] }).token);
database.closeDatabase();
process.env.INTENTMAIL_ACCESS_TOKEN_FILE = join(directory, 'owner.token');
const sync = []; const searches = [];
for (const account of accounts) {
  const result = await cli(['imap', 'sync', String(account.id)]);
  assert.equal(result.data.caughtUp, true); assert.equal(result.data.messagesAdded, 40);
  sync.push({ account, ...result });
  const found = await cli(['search', 'subject:invoice', '--account', String(account.id), '--json', '--limit', '100']);
  const expected = messages.filter(m => m.account === account.name && m.topic === 'invoice').map(m => m.subject).sort();
  assert.deepEqual(found.data.emails.map((m: { subject: string }) => m.subject).sort(), expected);
  searches.push({ account, expected, ...found });
}
// There is no shipping archive/restore command yet. Exercise a documented cold SQLite copy only.
await database.initDatabase(); database.getDatabase().pragma('wal_checkpoint(TRUNCATE)'); database.closeDatabase();
const recovered = join(directory, 'recovered'); mkdirSync(recovered, { mode: 0o700 });
copyFileSync(join(directory, 'mail.db'), join(recovered, 'mail.db'));
const recovery = [];
for (const account of accounts) {
  const result = await cli(['search', '', '--account', String(account.id), '--json', '--limit', '100'], join(recovered, 'mail.db'));
  assert.equal(result.data.total, 40);
  assert.deepEqual(result.data.emails.map((m: { subject: string }) => m.subject).sort(),
    messages.filter(m => m.account === account.name).map(m => m.subject).sort());
  recovery.push({ account, messages: result.data.total, elapsedMs: result.elapsedMs });
}
writeFileSync(join(root, 'intentmail-results.json'), JSON.stringify({ accounts, sync, searches, recovery,
  originalExport: { available: false, reason: 'Parsed mail and attachment metadata only; original MIME preservation is open Bead intent-mail-c0q' },
  recoveryScope: 'Cold SQLite copy, new directory and new CLI processes on the same host; clean-host packaging not qualified' }, null, 2));
console.log(JSON.stringify({ messages: 120, matches: searches.reduce((sum, s) => sum + s.expected.length, 0), recovered: 120 }));
