/** Verify the shared synthetic provider was not changed by the comparison readers. */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ImapFlow } from 'imapflow';
const root = resolve(process.argv[2]);
const fixture = JSON.parse(readFileSync(join(root, 'fixture.json'), 'utf8'));
assert.equal(fixture.seed, 'operator-comparison-v1');
const messages = JSON.parse(readFileSync(join(root, 'messages.json'), 'utf8')) as Array<{ account: string; mailbox: string; flags: string[] }>;
const snapshots = [];
for (const account of fixture.accounts as string[]) {
  const client = new ImapFlow({ host: fixture.host, port: fixture.directPort, secure: true,
    tls: { ca: readFileSync(join(root, 'ca.pem')) }, auth: { user: account + '@example.test', pass: 'synthetic-dovecot-fixture' }, logger: false });
  client.on('error', () => client.close()); await client.connect();
  try {
    for (const mailbox of fixture.folders as string[]) {
      const lock = await client.getMailboxLock(mailbox, { readOnly: true });
      try {
        const fetched = await client.fetchAll('1:*', { uid: true, flags: true });
        const observed = fetched.map(m => [...m.flags ?? []].sort());
        const expected = messages.filter(m => m.account === account && m.mailbox === mailbox).map(m => [...m.flags].sort());
        assert.deepEqual(observed, expected);
        snapshots.push({ account, mailbox, messages: fetched.length, flagsUnchanged: true });
      } finally { lock.release(); }
    }
  } finally { await client.logout(); }
}
writeFileSync(join(root, 'provider-flags-results.json'), JSON.stringify(snapshots, null, 2));
console.log(JSON.stringify({ unchangedMessages: snapshots.reduce((sum, s) => sum + s.messages, 0), folders: snapshots.length }));
