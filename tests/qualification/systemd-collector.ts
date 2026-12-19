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
    // When this call returns the SSH client and its server have both exited.
    const sshPid = count === 1 ? execFileSync('bash', ['tests/qualification/collector-ssh.sh'],
      { encoding: 'utf8', timeout: 45000 }).trim() : undefined;
    await admin.append('INBOX', rawMessage('synthetic collector ' + count));
    if (sshPid === undefined) sudo('systemctl', 'start', unit);
    const cursor = () => sudo('-u', 'intentmail', 'sqlite3', '-readonly', db,
      "SELECT json_extract(cursor_json,'$.lastUid') FROM sync_cursors WHERE folder_id='INBOX' AND account_id=1");
    for (let attempt = 0; attempt < 60 && cursor() !== String(count); attempt++) await delay(500);
    assert.equal(cursor(), String(count));
    const ids = sudo('-u', 'intentmail', 'sqlite3', '-readonly', db, 'SELECT id FROM emails ORDER BY id').split('\n');
    assert.equal(ids.length, count);
    if (count === 1) originalId = ids[0];
    assert.equal(ids[0], originalId);
    const pid = sudo('systemctl', 'show', '--value', '-p', 'MainPID', unit);
    if (sshPid !== undefined) assert.equal(pid, sshPid);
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
  // Kill only the main process. systemd must reap its detached child and start a fresh collector.
  sudo('systemctl', 'start', unit);
  const property = (name: string) => sudo('systemctl', 'show', '--value', '-p', name, unit);
  const workerFile = state + '/qualification-worker.pid';
  for (let cycle = 0; cycle < 2; cycle++) {
    const main = property('MainPID');
    for (let i = 0; i < 50 && !existsSync('/proc/' + sudo('cat', workerFile)); i++) await delay(100);
    const worker = sudo('cat', workerFile);
    assert.equal(sudo('cat', '/proc/' + worker + '/cgroup'), sudo('cat', '/proc/' + main + '/cgroup'));
    sudo('kill', '-KILL', main);
    for (let i = 0; i < 240; i++) {
      const next = property('MainPID');
      if (next !== '0' && next !== main && property('ActiveState') === 'active' &&
          sudo('cat', workerFile) !== worker) break;
      await delay(250);
    }
    assert.equal(property('ActiveState'), 'active');
    assert.notEqual(property('MainPID'), main);
    assert.notEqual(sudo('cat', workerFile), worker);
    assert.equal(existsSync('/proc/' + worker), false);
  }
  assert.equal(Number(property('NRestarts')), 2);
  await admin.append('INBOX', rawMessage('synthetic collector 4'));
  for (let i = 0; i < 120; i++) {
    const last = sudo('-u', 'intentmail', 'sqlite3', '-readonly', db,
      "SELECT json_extract(cursor_json,'$.lastUid') FROM sync_cursors WHERE account_id=1 AND folder_id='INBOX'");
    if (last === '4') break;
    await delay(500);
  }
  assert.equal(sudo('-u', 'intentmail', 'sqlite3', '-readonly', db,
    "SELECT json_extract(cursor_json,'$.lastUid') FROM sync_cursors WHERE account_id=1 AND folder_id='INBOX'"), '4');
  sudo('systemctl', 'stop', unit);
  const recovery = sudo('-u', 'intentmail', 'mktemp', '-d', '/tmp/intentmail-recovery-XXXXXXXX');
  const bundle = join(recovery, 'bundle');
  const cli = (databasePath: string, ...args: string[]) => sudo('-u', 'intentmail', 'env',
    'INTENTMAIL_DB_PATH=' + databasePath, '/usr/bin/node', '/opt/intentmail/dist/cli/index.js', 'archive', ...args);
  cli(db, 'snapshot', bundle);
  const originalReceipt = JSON.parse(cli(join(recovery, 'unused.db'), 'verify-snapshot', bundle));
  const decrypted = join(recovery, 'decrypted');
  const envelope = join(recovery, 'envelope');
  const ciphertextSha256 = sudo('-u', 'intentmail', 'bash', '/opt/intentmail/encrypted-recovery.sh',
    bundle, envelope, decrypted);
  assert.match(ciphertextSha256, /^[a-f0-9]{64}$/);
  // Remove the original state from the service's reach while preserving it for diagnosis.
  sudo('mv', state, join(scratch, 'original-state'));
  sudo('mv', bundle, join(scratch, 'original-bundle'));
  sudo('install', '-d', '-m', '0700', '-o', 'intentmail', '-g', 'intentmail', state);
  const restored = join(state, 'restored');
  const restoredDb = join(restored, 'intentmail.db');
  const receipt = JSON.parse(cli(join(recovery, 'unused.db'), 'restore-snapshot', decrypted, restored));
  assert.equal(receipt.manifestSha256, originalReceipt.manifestSha256);
  assert.equal(receipt.counts.messages, 4);
  const query = (sql: string) => sudo('-u', 'intentmail', 'sqlite3', '-readonly', restoredDb, sql);
  assert.equal(query('SELECT MIN(id) FROM emails'), originalId);
  assert.equal(query("SELECT json_extract(cursor_json,'$.lastUid') FROM sync_cursors WHERE folder_id='INBOX'"), '4');
  const override = join(scratch, 'restore.conf');
  writeFileSync(override, '[Service]\nEnvironment=INTENTMAIL_DB_PATH=' + restoredDb + '\n');
  sudo('install', '-m', '0644', override, '/etc/systemd/system/' + unit + '.d/restore.conf');
  sudo('systemctl', 'daemon-reload');
  await admin.append('INBOX', rawMessage('synthetic collector 5'));
  sudo('systemctl', 'start', unit);
  const lastUid = "SELECT json_extract(cursor_json,'$.lastUid') FROM sync_cursors WHERE folder_id='INBOX'";
  for (let i = 0; i < 120 && query(lastUid) !== '5'; i++) await delay(500);
  assert.equal(query(lastUid), '5');
  assert.equal(query('SELECT COUNT(*) FROM emails'), '5');
  assert.equal(query('SELECT MIN(id) FROM emails'), originalId);
  console.log(JSON.stringify({ ...receipt, ciphertextSha256, replicaLocation: 'same-host synthetic copy',
    backupKeySource: 'separate fixture key directory', resumedUid: 5, keySource: 'separately installed synthetic systemd credentials' }));
  console.log('Two abrupt main-process crashes restarted automatically, reaped detached children and resumed to UID 4.');
  console.log('Three start/SIGTERM cycles preserved INBOX UID progression 1,2,3 and the original local ID.');
} finally {
  try { sudo('systemctl', 'stop', unit); } finally {
    admin.close();
    await server.close();
    if (existsSync(join(scratch, 'original-state'))) sudo('rm', '-rf', '--', join(scratch, 'original-state'));
    if (existsSync(join(scratch, 'original-bundle'))) sudo('rm', '-rf', '--', join(scratch, 'original-bundle'));
    rmSync(scratch, { recursive: true, force: true });
  }
}
