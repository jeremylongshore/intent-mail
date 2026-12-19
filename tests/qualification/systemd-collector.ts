/** Runs only on a disposable GitHub-hosted Ubuntu VM with the release and unit installed. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ImapFlow } from 'imapflow';
import { dovecotServer, DOVECOT_PASSWORD } from '../helpers/dovecot.js';
import { rawMessage } from '../helpers/imap-server.js';

if (process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted') {
  throw new Error('Use the disposable hosted systemd qualification job');
}
const sudo = (...args: string[]) => execFileSync('sudo', ['-n', ...args], { encoding: 'utf8', timeout: 65000 }).trim();
const unit = 'intentmail-imap@1.service';
const state = '/var/lib/intentmail';
const db = state + '/intentmail.db';
const scratch = mkdtempSync(join(tmpdir(), 'intentmail-systemd-'));
const server = await dovecotServer();
const user = 'collector@example.invalid';
const admin = new ImapFlow({ host: '127.0.0.1', port: server.directPort, secure: true,
  tls: { ca: server.ca }, auth: { user, pass: DOVECOT_PASSWORD }, logger: false });
admin.on('error', () => admin.close());
try {
  process.env.INTENTMAIL_DB_PATH = join(scratch, 'seed.db');
  const database = await import('../../src/storage/database.js');
  await database.initDatabase();
  (await import('../../src/storage/migrations.js')).runMigrations();
  const { createAccount } = await import('../../src/storage/services/account-storage.js');
  const { EmailProvider } = await import('../../src/types/account.js');
  const account = createAccount({ provider: EmailProvider.IMAP, email: user });
  assert.equal(account.id, 1);
  (await import('../helpers/account-permissions.js')).approveFixtureAccount(1, 'archive');
  (await import('../../src/storage/services/imap-profile.js')).saveImapProfile(1, {
    host: '127.0.0.1', port: server.port, tls: 'implicit', user, ca: server.ca,
    password: { kind: 'systemd', name: 'imap-password' }, readOnly: true,
  }, { folderSelection: { include: ['INBOX'] } });
  const { token } = (await import('../../src/security/access.js')).issueAccessGrant({
    label: 'synthetic hosted collector', accountIds: [1], capabilities: ['read', 'sync'],
  });
  database.closeDatabase();
  writeFileSync(join(scratch, 'account-1.token'), token, { mode: 0o600 });
  writeFileSync(join(scratch, 'account-1.password'), DOVECOT_PASSWORD, { mode: 0o600 });
  (await import('../../src/storage/key-rotation.js')).createArchiveKeyFile(join(scratch, 'master.key'));
  for (const name of ['account-1.token', 'account-1.password', 'master.key']) {
    sudo('install', '-m', '0400', join(scratch, name), '/etc/intentmail/credentials/' + name);
  }
  sudo('install', '-d', '-m', '0700', '-o', 'intentmail', '-g', 'intentmail', state);
  sudo('install', '-m', '0600', '-o', 'intentmail', '-g', 'intentmail', join(scratch, 'seed.db'), db);
  await admin.connect();
  let originalId = '';
  for (let count = 1; count <= 3; count++) {
    await admin.append('INBOX', rawMessage('synthetic collector ' + count));
    sudo('systemctl', 'start', unit);
    const cursor = () => sudo('-u', 'intentmail', 'sqlite3', '-readonly', db,
      "SELECT json_extract(cursor_json,'$.lastUid') FROM sync_cursors WHERE folder_id='INBOX' AND account_id=1");
    for (let attempt = 0; attempt < 60 && cursor() !== String(count); attempt++) await delay(500);
    assert.equal(cursor(), String(count));
    const ids = sudo('-u', 'intentmail', 'sqlite3', '-readonly', db, 'SELECT id FROM emails ORDER BY id').split('\n');
    assert.equal(ids.length, count);
    if (count === 1) originalId = ids[0];
    assert.equal(ids[0], originalId);
    const pid = sudo('systemctl', 'show', '--value', '-p', 'MainPID', unit);
    assert.match(pid, /^[1-9]\d*$/);
    assert.equal(sudo('ps', '-o', 'user=', '-p', pid), 'intentmail');
    assert.equal(sudo('systemctl', 'show', '--value', '-p', 'KillMode', unit), 'control-group');
    const worker = sudo('cat', state + '/qualification-worker.pid');
    assert.match(worker, /^[1-9]\d*$/);
    const group = sudo('cat', '/proc/' + pid + '/cgroup');
    assert.ok(group.includes(unit));
    assert.equal(sudo('cat', '/proc/' + worker + '/cgroup'), group);
    sudo('systemctl', 'stop', unit);
    for (let i = 0; i < 20 && existsSync('/proc/' + worker); i++) await delay(100);
    assert.equal(existsSync('/proc/' + worker), false);
    assert.equal(sudo('systemctl', 'show', '--value', '-p', 'Result', unit), 'success');
    assert.equal(sudo('systemctl', 'show', '--value', '-p', 'MainPID', unit), '0');
  }
  console.log('Three start/SIGTERM cycles preserved INBOX UID progression 1,2,3 and the original local ID.');
} finally {
  try { sudo('systemctl', 'stop', unit); } finally {
    admin.close();
    await server.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}
