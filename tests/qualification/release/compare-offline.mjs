// Run from the repository root with node --import tsx. Fixtures only.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ImapFlow } from 'imapflow';
import { dovecotServer, DOVECOT_PASSWORD } from '../../helpers/dovecot.ts';

const [neverestPath, himalayaPath] = process.argv.slice(2);
if (!neverestPath || !himalayaPath) throw new Error('Supply paths to the Neverest and Himalaya executables');
const neverest = resolve(neverestPath);
const himalaya = resolve(himalayaPath);
const home = mkdtempSync(join(tmpdir(), 'intentmail-comparison-'));
const env = { HOME: home, PATH: '/usr/bin:/bin' };
process.env.INTENTMAIL_DB_PATH = join(home, 'archive', 'mail.db');
process.env.COMPARISON_IMAP_PASSWORD = DOVECOT_PASSWORD;
const { initDatabase, closeDatabase } = await import('../../../src/storage/database.ts');
const { runMigrations } = await import('../../../src/storage/migrations.ts');
const { createAccount } = await import('../../../src/storage/services/account-storage.ts');
const { approveFixtureAccount } = await import('../../helpers/account-permissions.ts');
const { saveImapProfile } = await import('../../../src/storage/services/imap-profile.ts');
const { syncImapAccount } = await import('../../../src/connectors/imap-sync.ts');
const { issueAccessGrant, withAccessToken } = await import('../../../src/security/access.ts');
const { listSourceArchives, readOriginal } = await import('../../../src/storage/services/source-archive.ts');
const { mailSearchTool } = await import('../../../src/mcp/tools/mail-search.ts');
const accounts = ['alpha', 'bravo'].map(name => ({ name, email: name + '@example.invalid', originals: [] }));
function run(binary, config, args) {
  return execFileSync(binary, ['-c', join(home, config), '--json', ...args],
    { env, encoding: 'utf8', timeout: 90000 });
}
async function append(server, account, n) {
  const bytes = Buffer.from(['From: fixture@example.invalid', 'To: ' + account.email,
    'Date: Tue, 01 Jan 2019 00:00:00 +0000', 'Message-ID: <common-' + n + '@example.invalid>',
    'Subject: shared needle', '', account.name + ' fixture ' + n, ''].join('\r\n'));
  const client = new ImapFlow({ host: '127.0.0.1', port: server.directPort, secure: true,
    logger: false, tls: { ca: server.ca }, auth: { user: account.email, pass: DOVECOT_PASSWORD } });
  await client.connect();
  try { await client.append('INBOX', bytes); }
  finally { await client.logout(); }
  account.originals.push(bytes.toString('base64'));
}
try {
  await initDatabase();
  runMigrations();
  const server = await dovecotServer();
  try {
    writeFileSync(join(home, 'ca.pem'), server.ca);
    const syncConfig = [], readConfig = [];
    for (const account of accounts) {
      account.id = createAccount({ provider: 'imap', email: account.email }).id;
      approveFixtureAccount(account.id, 'archive');
      saveImapProfile(account.id, { host: '127.0.0.1', port: server.directPort, tls: 'implicit',
        user: account.email, ca: server.ca, readOnly: true,
        password: { kind: 'env', name: 'COMPARISON_IMAP_PASSWORD' } }, { folderSelection: { include: ['INBOX'] } });
      await append(server, account, 1);
      const section = '[accounts.' + account.name + ']';
      const property = (key, value) => key + '=' + JSON.stringify(value);
      syncConfig.push(section, 'one-way=true', 'retain=true', 'store.root="~/store"',
        property('imap.server', 'imaps://localhost:' + server.directPort), property('imap.tls.cert', join(home, 'ca.pem')),
        property('imap.sasl.plain.username', account.email), property('imap.sasl.plain.password.raw', DOVECOT_PASSWORD),
        'imap.collection.filter.include=["INBOX"]');
      readConfig.push(section, 'pimdir.root="~/store"', property('pimdir.account', account.name));
    }
    writeFileSync(join(home, 'sync.toml'), syncConfig.join('\n'), { mode: 0o600 });
    writeFileSync(join(home, 'reader.toml'), readConfig.join('\n'));
    for (const [turn, expected] of [[1, 1], [1, 0], [0, 0]].entries()) {
      if (turn === 1) await append(server, accounts[0], 2);
      const counts = [];
      for (const account of accounts) {
        const result = await syncImapAccount(account.id);
        assert.equal(result.caughtUp, true);
        counts.push(result.messagesAdded);
      }
      assert.deepEqual(counts, expected);
      const lines = run(neverest, 'sync.toml', turn ? ['sync'] : ['sync', '--init']).trim().split('\n');
      const summaries = JSON.parse(lines.at(-1)).accounts;
      assert.equal(summaries.length, accounts.length);
      assert.deepEqual(accounts.map(a => summaries.find(s => s.account === a.name).report.itemPatch.length), expected);
    }
  } finally { await server.close(); }
  for (const account of accounts) {
    const grant = issueAccessGrant({ label: 'fixture reader', accountIds: [account.id], capabilities: ['read'] });
    await withAccessToken(grant.token, async () => {
      const search = await mailSearchTool.handler({ accountId: account.id, query: 'subject:needle' });
      const bytes = JSON.parse(search.content[0].text).emails.map(hit => {
        const [source] = listSourceArchives(account.id, { emailId: hit.id }).items;
        return readOriginal(account.id, source.id).toString('base64');
      });
      assert.deepEqual(bytes.sort(), [...account.originals].sort());
    });
    const read = args => JSON.parse(run(himalaya, 'reader.toml', ['-a', account.name, '-b', 'pimdir', ...args]));
    const hits = read(['envelope', 'search', 'subject:needle']).envelopes;
    assert.deepEqual(hits.map(hit => read(['message', 'read', '--raw', hit.id]).data).sort(),
      [...account.originals].sort());
  }
  console.log(JSON.stringify({ accounts: 2, additionsPerTurn: [[1,1],[1,0],[0,0]], offlineExactOriginals: [2,1] }));
} finally { closeDatabase(); rmSync(home, { recursive: true, force: true }); }
