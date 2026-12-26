import tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export interface TestMessage { uid: number; raw: Buffer; date: Date; flags: string[]; reportedSize?: number }
export interface TestMailbox { epoch: number; next: number; messages: TestMessage[]; specialUse?: string; flags?: string[]; deny?: boolean }
export function rawMessage(subject: string, body = 'Synthetic body', date = new Date()): Buffer {
  return Buffer.from(`From: Synthetic <sender@example.test>\r\nTo: owner@example.test\r\nSubject: ${subject}\r\nDate: ${date.toUTCString()}\r\nMessage-ID: <${subject.replace(/\W/g, '')}@example.test>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}\r\n`);
}
export function testTls() {
  const directory = mkdtempSync(join(tmpdir(), 'imap-sync-cert-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', join(directory, 'key'), '-out', join(directory, 'cert')], { stdio: 'ignore' });
  return { key: readFileSync(join(directory, 'key')), cert: readFileSync(join(directory, 'cert')),
    cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

export async function imapServer(credentials: { key: Buffer; cert: Buffer }, supportsIdle = true) {
  const boxes = new Map<string, TestMailbox>([['INBOX', { epoch: 1, next: 1, messages: [] }], ['Sent', { epoch: 2, next: 1, messages: [] }]]);
  const commands: Array<{ verb: string; folder?: string; args: string }> = [];
  const failures: Array<{ folder?: string; uid: number }> = [];
  const peers = new Set<{ socket: tls.TLSSocket; folder?: string; idleTag?: string }>();
  let denyLogin = false;
  let failUid: number | undefined;
  let removeUid: number | undefined;
  const server = tls.createServer(credentials, socket => {
    socket.setNoDelay(true); // Multi-chunk literal replies must not pay a delayed ACK per synthetic message.
    const peer = { socket } as { socket: tls.TLSSocket; folder?: string; idleTag?: string };
    peers.add(peer);
    socket.on('error', () => socket.destroy()); socket.on('close', () => peers.delete(peer));
    socket.write('* OK synthetic IMAP server\r\n');
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk.toString();
      while (buffer.includes('\r\n')) {
        const offset = buffer.indexOf('\r\n'); const line = buffer.slice(0, offset); buffer = buffer.slice(offset + 2);
        if (line === 'DONE' && peer.idleTag) {
          socket.write(`${peer.idleTag} OK idle done\r\n`); peer.idleTag = undefined; continue;
        }
        const [tag, command, ...rest] = line.split(' ');
        const verb = command === 'UID' ? `UID ${rest.shift()}` : command;
        const args = rest.join(' ');
        commands.push({ verb, folder: peer.folder, args: verb === 'LOGIN' ? '[redacted]' : args });
        const ok = () => socket.write(`${tag} OK done\r\n`);
        switch (verb) {
          case 'CAPABILITY': socket.write(`* CAPABILITY IMAP4rev1 NAMESPACE${supportsIdle ? ' IDLE' : ''}\r\n`); ok(); break;
          case 'LOGIN': if (denyLogin) socket.write(`${tag} NO [AUTHENTICATIONFAILED] synthetic CANARY credential diagnostic\r\n`); else ok(); break;
          case 'NAMESPACE': socket.write('* NAMESPACE (("" "/")) NIL NIL\r\n'); ok(); break;
          case 'LIST':
            for (const [path, box] of boxes) socket.write(`* LIST (\\HasNoChildren ${[...(box.flags ?? []), box.specialUse ?? (path === 'Sent' ? '\\Sent' : '')].join(' ')}) "/" "${path}"\r\n`);
            ok(); break;
          case 'LSUB': ok(); break;
          case 'STATUS': {
            const path = args.match(/^"([^"]+)"/)?.[1] ?? args.split(' ')[0];
            const box = boxes.get(path);
            if (!box || box.deny) { socket.write(`${tag} NO missing or forbidden\r\n`); break; }
            socket.write(`* STATUS "${path}" (MESSAGES ${box.messages.length})\r\n`); ok(); break;
          }
          case 'EXAMINE': {
            peer.folder = args.replace(/^"|"$/g, ''); const box = boxes.get(peer.folder);
            if (!box || box.deny) { socket.write(`${tag} NO missing or forbidden\r\n`); break; }
            socket.write(`* FLAGS (\\Seen \\Flagged)\r\n* ${box.messages.length} EXISTS\r\n* 0 RECENT\r\n* OK [UIDVALIDITY ${box.epoch}] valid\r\n* OK [UIDNEXT ${box.next}] next\r\n${tag} OK [READ-ONLY] examined\r\n`); break;
          }
          case 'UID SEARCH': {
            const box = boxes.get(peer.folder!)!;
            const range = args.match(/UID\s+(\d+):(\d+)/);
            const sinceMatch = args.match(/SINCE\s+(?:"([^"]+)"|([^ ]+))/);
            const since = sinceMatch ? new Date(sinceMatch[1] ?? sinceMatch[2]).getTime() : -Infinity;
            const ids = box.messages.filter(m => (!range || (m.uid >= Number(range[1]) && m.uid <= Number(range[2]))) && m.date.getTime() >= since).map(m => m.uid);
            socket.write(`* SEARCH${ids.length ? ' ' + ids.join(' ') : ''}\r\n`); ok(); break;
          }
          case 'UID FETCH': {
            const ranges = args.split(' ')[0].split(',').map(part => part.split(':').map(Number));
            const matches = (uid: number) => ranges.some(([a, b]) => uid >= a && uid <= (b ?? a));
            const box = boxes.get(peer.folder!)!;
            if (failUid !== undefined && matches(failUid)) { failures.push({ folder: peer.folder, uid: failUid }); failUid = undefined; socket.write(`${tag} NO temporary fixture failure\r\n`); break; }
            if (removeUid !== undefined && matches(removeUid)) { box.messages = box.messages.filter(m => m.uid !== removeUid); removeUid = undefined; }
            for (const message of box.messages.filter(m => matches(m.uid))) {
              const uid = message.uid;
              if (!args.includes('BODY.PEEK[')) {
                socket.write(`* ${box.messages.indexOf(message) + 1} FETCH (UID ${uid} FLAGS (${message.flags.join(' ')}))\r\n`); continue;
              }
              const max = Number(args.match(/<0\.(\d+)>/)?.[1] ?? message.raw.length);
              const source = message.raw.subarray(0, max);
              const d = message.date;
              const internalDate = `${String(d.getUTCDate()).padStart(2, '0')}-${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][d.getUTCMonth()]}-${d.getUTCFullYear()} 12:00:00 +0000`;
              socket.write(`* ${box.messages.indexOf(message) + 1} FETCH (UID ${uid} FLAGS (${message.flags.join(' ')}) INTERNALDATE "${internalDate}" RFC822.SIZE ${message.reportedSize ?? message.raw.length} BODY[]<0> {${source.length}}\r\n`);
              socket.write(source); socket.write(')\r\n');
            }
            ok(); break;
          }
          case 'IDLE': peer.idleTag = tag; socket.write('+ idling\r\n'); break;
          case 'NOOP': ok(); break;
          case 'LOGOUT': socket.write(`* BYE goodbye\r\n${tag} OK done\r\n`); socket.end(); break;
          default: socket.write(`${tag} BAD forbidden or unsupported fixture command\r\n`);
        }
      }
    });
  });
  server.on('tlsClientError', () => undefined);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    rejectLogin: (deny = true) => { denyLogin = deny; },
    port: (server.address() as AddressInfo).port, boxes, commands, failures, connections: () => peers.size,
    failNextFetch: (uid: number) => { failUid = uid; }, removeBeforeFetch: (uid: number) => { removeUid = uid; },
    append: (folder: string, subject: string, date = new Date(), raw?: Buffer) => {
      const box = boxes.get(folder)!; const message: TestMessage = { uid: box.next++, raw: raw ?? rawMessage(subject), date, flags: [] };
      box.messages.push(message);
      for (const peer of peers) if (peer.folder === folder && peer.idleTag) peer.socket.write(`* ${box.messages.length} EXISTS\r\n`);
      return message;
    },
    close: async () => { for (const p of peers) p.socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); },
  };
}
