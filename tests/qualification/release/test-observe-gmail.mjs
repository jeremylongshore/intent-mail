// Run with node --test after npm run build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('collects one authorized Gmail inventory and qualifies durable progress', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pilot-gmail-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.INTENTMAIL_DB_PATH = join(root, 'archive.db');
  process.env.INTENTMAIL_ACCESS_TOKEN_FILE = join(root, 'grant');
  process.env.INTENTMAIL_MASTER_KEY = 'a'.repeat(64);
  const { initDatabase, getDatabase, closeDatabase } = await import('../../../dist/storage/database.js');
  await initDatabase();
  t.after(closeDatabase);
  const { runMigrations } = await import('../../../dist/storage/migrations.js');
  runMigrations();
  const { createAccount } = await import('../../../dist/storage/services/account-storage.js');
  const { upsertEmail } = await import('../../../dist/storage/services/email-storage.js');
  const { upsertFolder, upsertMessageSource } = await import('../../../dist/storage/services/folder-state.js');
  const { issueAccessGrant } = await import('../../../dist/security/access.js');
  const { EmailProvider } = await import('../../../dist/types/account.js');
  const folderId = 'gmail:mailbox';
  function seed(name) {
    const { id } = createAccount({ email: name + '@example.invalid', provider: EmailProvider.GMAIL,
      tokens: { accessToken: 'fake', refreshToken: 'fake', expiresAt: '2099-01-01T00:00:00Z' } });
    upsertFolder({ accountId: id, folderId, displayName: 'Mailbox', selected: true });
    for (const present of [false, true]) {
      const remoteId = name + present;
      const email = upsertEmail({ accountId: id, providerMessageId: remoteId, from: { address: 'a@example.invalid' },
        to: [], subject: 'test', date: '2026-01-01T00:00:00Z' });
      upsertMessageSource({ accountId: id, folderId, epoch: '', remoteId, emailId: email.id, present });
    }
    return id;
  }
  const id = seed('first');
  const other = seed('other');
  const cursor = { kind: 'gmail', archiveVersion: 1, historyId: '10', phase: 'ready', includeSpamTrash: false };
  const db = getDatabase();
  db.prepare('INSERT INTO sync_cursors(account_id,folder_id,kind,cursor_json,revision) VALUES(?,?,?,?,1)')
    .run(id, folderId, 'gmail', JSON.stringify(cursor));
  const success = '2025-01-01T00:00:00Z';
  db.prepare('UPDATE accounts SET last_sync_at=? WHERE id=?').run(success, id);
  const grant = issueAccessGrant({ label: 'pilot', accountIds: [id], capabilities: ['read'] });
  writeFileSync(process.env.INTENTMAIL_ACCESS_TOKEN_FILE, grant.token, { mode: 0o600 });
  function observe(account = id, scope = 'mailbox-excluding-spam-trash') {
    return spawnSync(process.execPath, [fileURLToPath(new URL('./observe-gmail-archive.mjs', import.meta.url)),
      String(account), scope], { encoding: 'utf8' });
  }
  const result = observe();
  assert.equal(result.status, 0, result.stderr);
  const receipt = JSON.parse(result.stdout);
  assert.deepEqual(receipt.archiveIds, ['firsttrue']);
  assert.equal(receipt.caughtUpAt, Date.parse(success) / 1000);
  for (const denied of [observe(other), observe(id, 'mailbox-including-spam-trash')]) {
    assert.equal(denied.status, 1);
    assert.equal(denied.stdout, '');
  }
  db.prepare('UPDATE sync_cursors SET cursor_json=? WHERE account_id=?')
    .run(JSON.stringify({ ...cursor, phase: 'backfill' }), id);
  const partial = observe();
  assert.equal(partial.status, 0, partial.stderr);
  assert.equal(JSON.parse(partial.stdout).caughtUpAt, null);
});

test('provider comparison requires stable history, identity and complete pagination', async () => {
  const { compareGmail } = await import('./gmail-inventory.mjs');
  let changed = false;
  let repeat = false;
  const client = {
    async getUserProfile() { return { emailAddress: 'user@example.invalid', historyId: changed ? '12' : '11' }; },
    async listMessages({ pageToken, includeSpamTrash }) {
      assert.equal(includeSpamTrash, false);
      return pageToken ? { messages: [{ id: 'b' }], nextPageToken: repeat ? 'next' : undefined }
        : { messages: [{ id: 'a' }], nextPageToken: 'next' };
    },
  };
  const run = (snapshot, email = 'user@example.invalid') =>
    compareGmail(client, email, 'mailbox-excluding-spam-trash', snapshot);
  assert.deepEqual((await run(() => ({}))).providerIds, ['a', 'b']);
  await assert.rejects(run(() => { changed = true; return {}; }));
  await assert.rejects(run(() => ({}), 'other@example.invalid'));
  repeat = true;
  await assert.rejects(run(() => ({})));
});
