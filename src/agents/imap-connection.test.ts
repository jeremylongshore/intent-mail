import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import { ImapEmailConnector } from './imap-connector.js';
import { getEmailConnector, initEmailConnector } from './email-connector.js';
import { imapConfigFromEnv, type ImapConfig } from '../connectors/imap-config.js';

let directory: string;
let key: string;
let cert: string;
const secret = 'synthetic-imap-secret';
beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'intentmail-imap-test-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
    '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem')], { stdio: 'ignore' });
  key = readFileSync(join(directory, 'key.pem'), 'utf8');
  cert = readFileSync(join(directory, 'cert.pem'), 'utf8');
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

/** Real sockets/TLS and IMAP framing; record command verbs only, never credentials. */
async function fakeImap(mode: 'implicit' | 'starttls' | 'downgrade' = 'implicit', rejectAuth = false) {
  const verbs: string[] = [];
  const sockets = new Set<net.Socket>();
  let authentications = 0;
  const attach = (socket: net.Socket, encrypted: boolean, greet: boolean) => {
    sockets.add(socket);
    socket.on('error', () => { socket.destroy(); });
    socket.on('close', () => sockets.delete(socket));
    const capability = () => `IMAP4rev1 NAMESPACE${!encrypted && mode === 'starttls' ? ' STARTTLS' : ''}`;
    if (greet) socket.write(`* OK [CAPABILITY ${capability()}] Synthetic server\r\n`);
    let buffer = '';
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString();
      while (buffer.includes('\r\n')) {
        const end = buffer.indexOf('\r\n');
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        const [tag, verb] = line.split(' '); verbs.push(verb.toUpperCase());
        const ok = () => socket.write(`${tag} OK done\r\n`);
        switch (verb.toUpperCase()) {
          case 'CAPABILITY': socket.write(`* CAPABILITY ${capability()}\r\n`); ok(); break;
          case 'STARTTLS':
            ok(); socket.removeListener('data', onData);
            attach(new tls.TLSSocket(socket, { isServer: true, secureContext: tls.createSecureContext({ key, cert }) }), true, false);
            return;
          case 'LOGIN':
            authentications++;
            if (!encrypted || !line.includes(secret) || rejectAuth) socket.write(`${tag} NO [AUTHENTICATIONFAILED] rejected ${secret}\r\n`);
            else ok();
            break;
          case 'NAMESPACE': socket.write('* NAMESPACE (("" "/")) NIL NIL\r\n'); ok(); break;
          case 'LIST':
            socket.write('* LIST (\\HasNoChildren) "/" "INBOX"\r\n* LIST (\\HasNoChildren \\Sent) "/" "Sent"\r\n'); ok(); break;
          case 'LSUB': ok(); break;
          case 'LOGOUT': socket.write(`* BYE logout\r\n${tag} OK done\r\n`); socket.end(); break;
          default: socket.write(`${tag} BAD unsupported\r\n`);
        }
      }
    };
    socket.on('data', onData);
  };
  const server = mode === 'implicit' ? tls.createServer({ key, cert }, socket => attach(socket, true, true))
    : net.createServer(socket => attach(socket, false, true));
  server.on('tlsClientError', () => { /* Expected on certificate rejection. */ });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  const config: ImapConfig = { host: '127.0.0.1', port, tls: mode === 'implicit' ? 'implicit' : 'starttls',
    user: 'synthetic@example.test', password: { kind: 'env', name: 'TEST_IMAP_PASSWORD' },
    preset: 'generic', readOnly: true, ca: cert };
  return { config, verbs, authentications: () => authentications,
    close: async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}

describe('generic IMAP connection', () => {
  it.each(['implicit', 'starttls'] as const)('logs in and lists INBOX/Sent over %s TLS with no Gmail configuration', async mode => {
    const server = await fakeImap(mode);
    const connector = new ImapEmailConnector(server.config);
    vi.stubEnv('TEST_IMAP_PASSWORD', secret);
    vi.stubEnv('GMAIL_APP_PASSWORD', undefined); vi.stubEnv('GMAIL_USER_EMAIL', undefined);
    try {
      const connecting = connector.connect();
      await expect(connector.connect()).rejects.toThrow('already in progress');
      await connecting;
      expect(await connector.isConnected()).toBe(true);
      expect(await connector.getFolders()).toEqual(['INBOX', 'Sent']);
      await connector.connect(); // Idempotent; no second login.
      expect(server.authentications()).toBe(1);
      await expect(connector.markAsRead(['1'])).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
      await expect(connector.send({ to: [], subject: '', body: '' })).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
      await connector.disconnect();
      expect(await connector.isConnected()).toBe(false);
      expect(server.verbs.every(v => ['CAPABILITY', 'STARTTLS', 'LOGIN', 'NAMESPACE', 'LIST', 'LSUB', 'LOGOUT'].includes(v))).toBe(true);
    } finally { await connector.disconnect(); await server.close(); }
  });
  it('refuses STARTTLS downgrade before transmitting credentials', async () => {
    const server = await fakeImap('downgrade');
    const connector = new ImapEmailConnector(server.config);
    vi.stubEnv('TEST_IMAP_PASSWORD', secret);
    try {
      await expect(connector.connect()).rejects.toThrow('IMAP connection failed');
      expect(server.authentications()).toBe(0);
      expect(await connector.isConnected()).toBe(false);
    } finally { await server.close(); }
  });
  it('refuses an untrusted certificate before authentication', async () => {
    const server = await fakeImap();
    const connector = new ImapEmailConnector({ ...server.config, ca: undefined });
    vi.stubEnv('TEST_IMAP_PASSWORD', secret);
    try {
      await expect(connector.connect()).rejects.toThrow('IMAP connection failed');
      expect(server.authentications()).toBe(0);
    } finally { await server.close(); }
  });
  it('sanitizes malicious authentication responses and leaves no usable connection', async () => {
    const server = await fakeImap('implicit', true);
    const connector = new ImapEmailConnector(server.config);
    vi.stubEnv('TEST_IMAP_PASSWORD', secret);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(connector.connect()).rejects.toThrow(/^IMAP connection failed;/);
      expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
      expect(await connector.isConnected()).toBe(false);
    } finally { await connector.disconnect(); await server.close(); }
  });
  it('normal initialization requires archive credentials and never falls back to Gmail or mock data', async () => {
    // Configuration validation fails before any network attempt.
    for (const name of Object.keys(process.env)) if (name.startsWith('IMAP_')) vi.stubEnv(name, undefined);
    vi.stubEnv('IMAP_HOST', 'invalid/host'); vi.stubEnv('IMAP_USER', 'synthetic@example.test');
    vi.stubEnv('GMAIL_APP_PASSWORD', undefined); vi.stubEnv('GMAIL_USER_EMAIL', undefined);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubEnv('INTENTMAIL_ACCESS_TOKEN_FILE', '');
    await expect(initEmailConnector()).rejects.toThrow('INTENTMAIL_ACCESS_TOKEN_FILE is required');
    expect(() => getEmailConnector()).toThrow('Archive connector is not initialized');
    expect(log.mock.calls.flat().join(' ')).not.toMatch(/Gmail|mock/);
  });
  it('environment configuration selects the generic host and rejects missing credentials', async () => {
    const config = imapConfigFromEnv({ IMAP_HOST: 'imap.example.test', IMAP_USER: 'synthetic@example.test', IMAP_PASSWORD_ENV: 'MISSING_TEST_SECRET' });
    vi.stubEnv('MISSING_TEST_SECRET', undefined);
    await expect(new ImapEmailConnector(config).connect()).rejects.toThrow('IMAP connection failed');
  });
});
