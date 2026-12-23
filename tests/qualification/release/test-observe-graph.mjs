import test from 'node:test';
import assert from 'node:assert/strict';
import { compareGraph } from './graph-inventory.mjs';

test('compares independent paginated immutable IDs with a single archive snapshot', async () => {
  const client = {
    async getUserProfile() { return { emailAddress: 'owner@example.invalid' }; },
    async getDelta(folder, link) {
      if (!link) return { value: [{ id: 'kept' }, { id: 'removed' }], '@odata.nextLink': 'next' };
      if (link === 'next') return { value: [{ id: 'removed', '@removed': {} }], '@odata.deltaLink': 'checkpoint' };
      return { value: [], '@odata.deltaLink': 'new' };
    },
  };
  let reads = 0;
  const compare = () => compareGraph(client, 'owner@example.invalid', ['a', 'b'], () => ({ at: ++reads }));
  assert.deepEqual(await compare(), { at: 1, providerIds: ['["a","kept"]', '["b","kept"]'] });
  const delta = client.getDelta;
  client.getDelta = (folder, link) => link === 'checkpoint' ? { value: [{ id: 'changed' }], '@odata.deltaLink': 'new' } : delta(folder, link);
  await assert.rejects(compare());
  assert.equal(reads, 2);
  client.getDelta = async () => ({ value: [], '@odata.nextLink': 'loop' });
  await assert.rejects(compare());
  client.getDelta = async () => ({ value: [] });
  await assert.rejects(compare());
  client.getUserProfile = async () => ({ emailAddress: 'other@example.invalid' });
  await assert.rejects(compare());
  assert.equal(reads, 2);
});

test('built observer compares a scoped SQLite snapshot with a synthetic Graph transport', async t => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const root = mkdtempSync(join(tmpdir(), 'pilot-graph-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.INTENTMAIL_DB_PATH = join(root, 'archive.db');
  process.env.INTENTMAIL_ACCESS_TOKEN_FILE = join(root, 'grant');
  process.env.INTENTMAIL_MASTER_KEY = 'e'.repeat(64);
  const { initDatabase, getDatabase, closeDatabase } = await import('../../../dist/storage/database.js');
  await initDatabase();
  t.after(closeDatabase);
  const { runMigrations } = await import('../../../dist/storage/migrations.js');
  runMigrations();
  const { createAccount } = await import('../../../dist/storage/services/account-storage.js');
  const { issueAccessGrant } = await import('../../../dist/security/access.js');
  const { consentScopes } = await import('../../../dist/security/oauth-consent.js');
  const { upsertFolder, upsertMessageSource } = await import('../../../dist/storage/services/folder-state.js');
  const { upsertEmail } = await import('../../../dist/storage/services/email-storage.js');
  const email = 'pilot@example.invalid';
  const { id } = createAccount({ provider: 'outlook', email, tokens: { accessToken: 'fixture', refreshToken: 'fixture', expiresAt: '2099-01-01' } });
  getDatabase().prepare("INSERT INTO account_consent(account_id,profile,scopes,status,updated_at) VALUES(?,'archive',?,'active',?)")
    .run(id, JSON.stringify(consentScopes('outlook', 'archive')), Date.now());
  upsertFolder({ accountId: id, folderId: 'folder', displayName: 'Synthetic', selected: true });
  const stored = upsertEmail({ accountId: id, providerMessageId: 'm', from: { address: email }, to: [], subject: 'fixture', date: '2026-01-01' });
  upsertMessageSource({ accountId: id, folderId: 'folder', epoch: 'immutable', remoteId: 'm', emailId: stored.id, present: true });
  const grant = issueAccessGrant({ label: 'pilot', accountIds: [id], capabilities: ['read'] });
  writeFileSync(process.env.INTENTMAIL_ACCESS_TOKEN_FILE, grant.token, { mode: 0o600 });
  const preload = join(root, 'transport.mjs');
  writeFileSync(preload, `globalThis.fetch = async (url, init) => {
    const u = new URL(url);
    if (u.origin !== 'https://graph.microsoft.com' || (init.method || 'GET') !== 'GET') throw Error();
    if (u.pathname === '/v1.0/me') return Response.json({ mail: 'pilot@example.invalid' });
    if (u.pathname !== '/v1.0/me/mailFolders/folder/messages/delta' || !new Headers(init.headers).get('prefer')?.includes('ImmutableId')) throw Error();
    return Response.json({ value: u.searchParams.has('$deltatoken') ? [] : [{ id:'m' }], '@odata.deltaLink': u.origin+u.pathname+'?$deltatoken=stable' });
  };`);
  const observe = folder => spawnSync(process.execPath, ['--import', preload,
    fileURLToPath(new URL('./observe-graph-archive.mjs', import.meta.url)), String(id), folder], { encoding: 'utf8',
    env: { ...process.env, OUTLOOK_CLIENT_ID: 'fixture', OUTLOOK_CLIENT_SECRET: 'fixture' } });
  const result = observe('folder');
  assert.equal(result.status, 0, result.stderr);
  const receipt = JSON.parse(result.stdout);
  assert.deepEqual(receipt.providerIds, ['["folder","m"]']);
  assert.deepEqual(receipt.archiveIds, receipt.providerIds);
  assert.equal(receipt.caughtUpAt, null);
  const denied = observe('unselected');
  assert.equal(denied.status, 1);
  assert.equal(denied.stdout, '');
  getDatabase().prepare('DELETE FROM credential_key_state').run();
  assert.equal(observe('folder').status, 1);
  assert.equal(getDatabase().prepare('SELECT COUNT(*) FROM credential_key_state').pluck().get(), 0);
});
