import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import { testTls } from './imap-server.js';

// Official 2.4.5 multi-platform manifest, pinned after registry verification.
export const DOVECOT_IMAGE = 'dovecot/dovecot@sha256:6b9904b24238f93539a54e409a0b93afe19fe03775844102a17b45a79e2d4ff5';
export const DOVECOT_PASSWORD = 'synthetic-dovecot-fixture';
export async function dovecotServer(extensions = true) {
  const root = mkdtempSync(join(tmpdir(), 'intentmail-dovecot-')); const cert = testTls();
  chmodSync(root, 0o755); // Synthetic certificates only; container's unprivileged UID must read them.
  for (const [name, value] of [['cert.pem', cert.cert], ['key.pem', cert.key]] as const) {
    writeFileSync(join(root, name), value, { mode: 0o644 }); chmodSync(join(root, name), 0o644);
  }
  writeFileSync(join(root, 'dovecot.conf'), `dovecot_config_version = 2.4.3
  dovecot_storage_version = 2.4.3
  base_dir = /run/dovecot
  state_dir = /run/dovecot
  protocols = imap
  log_path = /dev/stdout
  mail_driver = maildir
  mail_path = ~/mail
  mail_home = /srv/vmail/%{user | lower}
  mail_uid = vmail
  mail_gid = vmail
  auth_mechanisms = plain login
  # Omit compression so the synthetic TLS observer can inspect every command.
  imap_capability = IMAP4rev1 SASL-IR NAMESPACE ENABLE UIDPLUS MOVE SPECIAL-USE LIST-EXTENDED UNSELECT${extensions ? ' IDLE CONDSTORE QRESYNC' : ''}
  ssl = required
  ssl_server {
    cert_file = /fixtures/cert.pem
    key_file = /fixtures/key.pem
  }
  passdb static {
    password = {PLAIN}${DOVECOT_PASSWORD}
  }
  namespace inbox {
    inbox = yes
    separator = /
    mailbox Gesendet {
      auto = create
      special_use = \\Sent
    }
  }
  !include /etc/dovecot/vendor.d/rootless.conf
  service imap-login {
    chroot =
    inet_listener imap {
      port = 0
    }
  }
  `, { mode: 0o644 }); chmodSync(join(root, 'dovecot.conf'), 0o644);
  let container = '';
  const commands: Array<{ verb: string; args: string }> = [];
  const sockets = new Set<tls.TLSSocket>();
  let directPort = 0;
  const proxy = tls.createServer({ key: cert.key, cert: cert.cert }, downstream => {
    sockets.add(downstream); downstream.on('error', () => downstream.destroy()); downstream.on('close', () => sockets.delete(downstream));
    const upstream = tls.connect({ host: '127.0.0.1', port: directPort, ca: cert.cert, servername: 'localhost', rejectUnauthorized: true });
    sockets.add(upstream); upstream.on('close', () => { sockets.delete(upstream); downstream.destroy(); });
    downstream.on('close', () => upstream.destroy()); upstream.on('error', () => downstream.destroy());
    let buffer = '';
    downstream.on('data', chunk => {
      buffer += chunk.toString();
      while (buffer.includes('\r\n')) {
        const n = buffer.indexOf('\r\n'); const line = buffer.slice(0, n); buffer = buffer.slice(n + 2);
        const match = line.match(/^\S+ (UID \S+|[A-Z]+)(?: (.*))?$/);
        if (match) commands.push({ verb: match[1], args: /LOGIN|AUTHENTICATE/.test(match[1]) ? '[synthetic auth redacted]' : match[2] ?? '' });
      }
    });
    downstream.pipe(upstream); upstream.pipe(downstream);
  });
  async function close() {
    for (const socket of sockets) socket.destroy();
    if (proxy.listening) await new Promise<void>(resolve => proxy.close(() => resolve()));
    if (container) { execFileSync('docker', ['rm', '-f', container], { stdio: 'ignore', timeout: 15000 }); container = ''; }
    cert.cleanup(); rmSync(root, { recursive: true, force: true });
  }
  try {
    container = execFileSync('docker', ['run', '-d', '--rm', '--security-opt=no-new-privileges', '--read-only',
      '--tmpfs', '/tmp:uid=1000,gid=1000', '--tmpfs', '/run/dovecot:uid=1000,gid=1000', '--tmpfs', '/srv/vmail:uid=1000,gid=1000,mode=0700',
      '-v', `${root}:/fixtures:ro`, '-v', `${join(root, 'dovecot.conf')}:/etc/dovecot/dovecot.conf:ro`,
      '-p', '127.0.0.1::31993', DOVECOT_IMAGE], { encoding: 'utf8', timeout: 30000 }).trim();
    directPort = Number(execFileSync('docker', ['port', container, '31993/tcp'], { encoding: 'utf8', timeout: 10000 }).trim().split(':').at(-1));
    let ready = false;
    for (let attempt = 0; attempt < 50; attempt++) {
      ready = await new Promise<boolean>(resolve => {
        const socket = tls.connect({ host: '127.0.0.1', port: directPort, ca: cert.cert, servername: 'localhost', rejectUnauthorized: true });
        const done = (ok: boolean) => { socket.destroy(); resolve(ok); };
        socket.setTimeout(500, () => done(false)); socket.once('data', () => done(true)); socket.once('error', () => done(false)); socket.once('close', () => resolve(false));
      });
      if (ready) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!ready) throw new Error('Dovecot did not start: ' + execFileSync('docker', ['logs', container], { encoding: 'utf8', timeout: 5000 }));
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
    return { port: (proxy.address() as AddressInfo).port, directPort, ca: cert.cert.toString(), commands, close,
      version: () => execFileSync('docker', ['exec', container, '/dovecot/sbin/dovecot', '--version'], { encoding: 'utf8' }).trim() };
  } catch (error) { await close(); throw error; }
}
