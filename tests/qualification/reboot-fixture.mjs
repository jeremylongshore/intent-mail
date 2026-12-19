// Executed from the installed release in a new guest containing only synthetic mail.
import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { ImapFlow } from 'imapflow';
import { initDatabase, closeDatabase } from './dist/storage/database.js';
import { runMigrations } from './dist/storage/migrations.js';
import { createAccount } from './dist/storage/services/account-storage.js';
import { writeContentPolicy } from './dist/security/content-policy.js';
import { saveImapProfile } from './dist/storage/services/imap-profile.js';
import { issueAccessGrant } from './dist/security/access.js';

const user = 'fixture';
const ca = readFileSync('/etc/dovecot/intentmail-cert.pem', 'utf8');
const connection = { host: '127.0.0.1', port: 993, user, ca };
if (process.argv[2] === 'seed') {
  await initDatabase();
  try {
    runMigrations();
    const account = createAccount({ provider: 'imap', email: 'fixture@example.invalid' });
    assert.equal(account.id, 1);
    writeContentPolicy(1, { archive: { ownership: 'personal', allowed: true, approvalReference: 'synthetic reboot qualification' } });
    saveImapProfile(1, { ...connection, user: account.email, tls: 'implicit', readOnly: true,
      password: { kind: 'systemd', name: 'imap-password' } }, { folderSelection: { include: ['INBOX'] }, pollingInterval: 1000 });
    const grant = issueAccessGrant({ label: 'reboot fixture', accountIds: [1], capabilities: ['read', 'sync'] });
    writeFileSync('/var/lib/intentmail/fixture.token', grant.token, { flag: 'wx', mode: 0o600 });
  } finally { closeDatabase(); }
} else {
  const sequence = process.argv[2];
  assert.ok(sequence === '1' || sequence === '2');
  const client = new ImapFlow({ host: connection.host, port: connection.port, secure: true, tls: { ca },
    auth: { user, pass: readFileSync('/etc/intentmail/credentials/account-1.password', 'utf8').trim() }, logger: false });
  await client.connect();
  try {
    await client.append('INBOX', Buffer.from('From: fixture@example.invalid\r\nTo: fixture@example.invalid\r\nSubject: Reboot ' +
      sequence + '\r\nMessage-ID: <reboot-' + sequence + '@example.invalid>\r\nDate: ' + new Date().toUTCString() +
      '\r\n\r\nSynthetic reboot qualification.\r\n'));
  } finally { await client.logout(); }
}
