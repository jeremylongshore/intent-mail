/** Synthetic-only shared mailbox for the operator comparison. Stop with SIGTERM. */
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { ImapFlow } from 'imapflow';
import { dovecotServer, DOVECOT_PASSWORD, DOVECOT_IMAGE } from '../tests/helpers/dovecot.js';
import { fixtureMessage, sha256 } from '../src/benchmarks/corpus.js';

const root = resolve(process.argv[2] ?? '');
if (!process.argv[2] || existsSync(root)) throw new Error('Supply a new directory for synthetic comparison fixtures');
process.umask(0o077);
mkdirSync(root, { recursive: true, mode: 0o700 });
const server = await dovecotServer();
const accounts = ['personal', 'business', 'work'];
const folders = ['INBOX', 'Gesendet', 'Projects/客户/Solar', 'Archive'];
const seed = 'operator-comparison-v1';
const messages = Array.from({ length: 120 }, (_, i) => ({ ...fixtureMessage(seed, i),
  account: accounts[i % 3], mailbox: folders[i % 4] }));
try {
  for (const account of accounts) {
    const client = new ImapFlow({ host: '127.0.0.1', port: server.directPort, secure: true,
      tls: { ca: server.ca }, auth: { user: `${account}@example.test`, pass: DOVECOT_PASSWORD }, logger: false });
    client.on('error', () => client.close());
    await client.connect();
    try {
      for (const folder of folders.slice(2)) await client.mailboxCreate(folder);
      for (const message of messages.filter(m => m.account === account)) {
        await client.append(message.mailbox, Buffer.from(message.mimeBase64, 'base64'), message.flags, new Date(message.date));
      }
    } finally { await client.logout(); }
  }
  writeFileSync(join(root, 'ca.pem'), server.ca);
  writeFileSync(join(root, 'messages.json'), JSON.stringify(messages, null, 2));
  writeFileSync(join(root, 'fixture.json'), JSON.stringify({ seed, count: messages.length, accounts, folders,
    date: new Date().toISOString().slice(0, 10), sourceRevision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    host: '127.0.0.1', port: server.port, directPort: server.directPort, image: DOVECOT_IMAGE,
    version: server.version(), messagesHash: sha256(JSON.stringify(messages)) }, null, 2));
  const neverest = accounts.map(account => `[accounts.${account}]
one-way = true
retain = true
store.root = ${JSON.stringify(join(root, 'pimdir'))}
imap.server = "imaps://localhost:${server.port}"
imap.tls.cert = ${JSON.stringify(join(root, 'ca.pem'))}
imap.sasl.plain.username = "${account}@example.test"
imap.sasl.plain.password.raw = "${DOVECOT_PASSWORD}"
imap.collection.create = false
imap.collection.delete = false
imap.collection.rename = false
imap.flag.update = false
imap.item.create = false
imap.item.delete = false
`).join('\n');
  const himalaya = accounts.map(account => `[accounts.${account}]
pimdir.root = ${JSON.stringify(join(root, 'pimdir'))}
pimdir.account = "${account}"
`).join('\n');
  writeFileSync(join(root, 'neverest.toml'), neverest);
  writeFileSync(join(root, 'himalaya.toml'), himalaya);
  writeFileSync(join(root, 'ready'), 'ready\n');
  console.log(JSON.stringify({ root, port: server.port, directPort: server.directPort, count: messages.length }));
  await new Promise<void>(resolve => { process.once('SIGTERM', resolve); process.once('SIGINT', resolve); });
} finally {
  writeFileSync(join(root, 'imap-commands.json'), JSON.stringify(server.commands, null, 2));
  await server.close();
}
