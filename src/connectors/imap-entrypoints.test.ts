import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import net from 'node:net';
import { imapServer, testTls } from '../../tests/helpers/imap-server.js';

const directory = mkdtempSync(join(tmpdir(), 'intentmail-imap-entry-'));
const oldMask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(directory, 'state', 'mail.db');
process.env.TEST_SYNC_PASSWORD = 'synthetic-password';
const { approveFixtureAccount } = await import('../../tests/helpers/account-permissions.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../storage/database.js');
const { registerImapAccount, runImapSync, previewImapSetup, verifyImapSetup } = await import('../cli/commands/imap.js');
const { listConfiguredAccounts } = await import('../cli/commands/accounts.js');
const { retention } = await import('../cli/commands/retention.js');
const { issueAccessGrant, revokeAccessGrant, withAccessToken } = await import('../security/access.js');
const { readContentPolicy } = await import('../security/content-policy.js');
const { mailSyncTool } = await import('../mcp/tools/mail-sync.js');
const { getFolderCursor } = await import('../storage/services/folder-state.js');
const { resumeAccountSync } = await import('../sync/schedule.js');
let cert: ReturnType<typeof testTls>;
let server: Awaited<ReturnType<typeof imapServer>>;
let id: number;
let profilePath: string;
beforeAll(async () => {
  cert = testTls(); server = await imapServer(cert);
  const profile = { connection: { host: '127.0.0.1', port: server.port, tls: 'implicit', user: 'entry@example.test',
    password: { kind: 'env', name: 'TEST_SYNC_PASSWORD' }, ca: cert.cert.toString() }, sync: { pageSize: 1, maxPages: 1,
      backfillDays: 30, aliases: ['alias@example.test'] } };
  profilePath = join(directory, 'profile.json'); writeFileSync(profilePath, JSON.stringify(profile), { mode: 0o600 });
  id = (await registerImapAccount(profilePath)).accountId;
  expect((await registerImapAccount(profilePath)).accountId).toBe(id);
  await initDatabase();
  const { writeAccessTokenFile } = await import('../security/credential-file.js');
  const credential = issueAccessGrant({ label: 'CLI collector fixture', accountIds: [id], capabilities: ['read', 'sync'] });
  process.env.INTENTMAIL_ACCESS_TOKEN_FILE = join(directory, 'collector.token');
  writeAccessTokenFile(process.env.INTENTMAIL_ACCESS_TOKEN_FILE, credential.token);
});
afterAll(async () => { closeDatabase(); await server.close(); cert.cleanup(); process.umask(oldMask); rmSync(directory, { recursive: true, force: true }); });

describe('IMAP CLI and MCP', () => {
  it('previews without networking and verifies TLS, selection and bounded estimates before account writes', async () => {
    const before = getDatabase().prepare('SELECT COUNT(*) count FROM accounts').get() as { count: number };
    const preview = previewImapSetup(profilePath);
    expect(preview).toMatchObject({ network: 'not contacted', accountWillBeCreated: false,
      capabilities: { mailboxAccess: ['read'], collection: ['read', 'sync'], providerWrites: [] },
      policy: { tlsVerification: 'required', managedAccountExport: 'not assumed; confirm permission with the account owner' } });
    expect(JSON.stringify(preview)).not.toContain('synthetic-password');
    const customPath = join(directory, 'verify-selection.json');
    writeFileSync(customPath, JSON.stringify({ ...JSON.parse(readFileSync(profilePath, 'utf8')),
      sync: { ...JSON.parse(readFileSync(profilePath, 'utf8')).sync, folderSelection: { include: ['INBOX'] } } }), { mode: 0o600 });
    const commandIndex = server.commands.length;
    const verified = await verifyImapSetup(customPath);
    expect(verified).toMatchObject({ verified: true, login: 'successful', tls: 'verified', selectedFolders: ['INBOX'],
      backfillDays: 30, aliases: { values: ['alias@example.test'], source: 'explicit profile input' },
      estimate: { exactForBackfillWindow: false, allTimeMessageCountUpperBound: 0 } });
    expect(verified.estimate.folders).toEqual([{ folder: 'INBOX', allTimeMessageCountUpperBound: 0 }]);
    const verifyCommands = server.commands.slice(commandIndex);
    expect(verifyCommands.some(item => item.verb === 'STATUS')).toBe(true);
    expect(verifyCommands.at(-1)?.verb).toBe('LOGOUT');
    expect(verifyCommands.some(item => /FETCH|EXAMINE|SELECT|STORE|MOVE|COPY|APPEND|EXPUNGE/.test(item.verb))).toBe(false);
    expect(getDatabase().prepare('SELECT COUNT(*) count FROM accounts').get()).toEqual(before);
    expect(listConfiguredAccounts().find(account => account.id === id)).toMatchObject({ backend: 'imap',
      capabilities: [], aliases: ['alias@example.test'] });
    expect(JSON.stringify(listConfiguredAccounts())).not.toContain('synthetic-password');
  });

  it('does not persist accounts when login, certificate trust or host verification fails', async () => {
    const before = getDatabase().prepare('SELECT COUNT(*) count FROM accounts').get() as { count: number };
    const base = JSON.parse(readFileSync(profilePath, 'utf8')) as { connection: Record<string, unknown>; sync: unknown };
    const rejected = join(directory, 'rejected.json');
    writeFileSync(rejected, JSON.stringify({ ...base, connection: { ...base.connection, user: 'rejected@example.test' } }), { mode: 0o600 });
    server.rejectLogin();
    await expect(registerImapAccount(rejected)).rejects.toMatchObject({ code: 'IMAP_AUTH_REQUIRED' });
    server.rejectLogin(false);
    expect(getDatabase().prepare('SELECT COUNT(*) count FROM accounts').get()).toEqual(before);

    const untrusted = join(directory, 'untrusted.json');
    const noCa = { ...base.connection }; delete noCa.ca;
    writeFileSync(untrusted, JSON.stringify({ ...base, connection: { ...noCa, user: 'untrusted@example.test' } }), { mode: 0o600 });
    await expect(registerImapAccount(untrusted)).rejects.toMatchObject({ code: 'IMAP_TLS_TRUST_FAILED' });
    expect(getDatabase().prepare('SELECT COUNT(*) count FROM accounts').get()).toEqual(before);

    const probe = net.createServer();
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const unavailablePort = (probe.address() as net.AddressInfo).port;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    const unavailable = join(directory, 'unavailable.json');
    writeFileSync(unavailable, JSON.stringify({ ...base, connection: { ...base.connection, port: unavailablePort,
      user: 'unavailable@example.test' } }), { mode: 0o600 });
    const failure = await registerImapAccount(unavailable).catch(error => error as Error & { code?: string });
    expect(failure).toMatchObject({ code: 'IMAP_HOST_UNAVAILABLE' });
    expect(failure.message).not.toContain('synthetic-password');
    expect(getDatabase().prepare('SELECT COUNT(*) count FROM accounts').get()).toEqual(before);
  });

  it('registers only secret references and reports partial MCP progress without OAuth', async () => {
    expect(readContentPolicy(id)).toEqual({ cloudProviders: [], externalClients: [], attachmentTextSearch: false, localModel: null, exportsAllowed: false, archive: null });
    approveFixtureAccount(id);
    server.append('INBOX', 'first'); server.append('INBOX', 'second'); server.append('Sent', 'sent');
    // Even malformed OAuth token fields must not be decrypted for an IMAP account.
    getDatabase().prepare("UPDATE accounts SET access_token='enc:v1:bad',refresh_token='enc:v1:bad',token_enc_version=1 WHERE id=?").run(id);
    const profile = getDatabase().prepare('SELECT connection_json FROM imap_profiles WHERE account_id=?').get(id) as { connection_json: string };
    expect(profile.connection_json).not.toContain('synthetic-password');
    const first = JSON.parse((await authorizedSync({ accountId: id, maxMessages: 2 })).content[0].text);
    expect(first).toMatchObject({ success: true, provider: 'imap', caughtUp: false, messagesAdded: 1,
      coverage: expect.arrayContaining([expect.objectContaining({ folderId: 'Sent', status: 'pending' })]) });
    const second = JSON.parse((await authorizedSync({ accountId: id })).content[0].text);
    expect(second).toMatchObject({ success: true, provider: 'imap', caughtUp: false, messagesAdded: 1 });
    const third = JSON.parse((await authorizedSync({ accountId: id })).content[0].text);
    expect(third).toMatchObject({ success: true, caughtUp: true, messagesAdded: 1 });
    const cursor = getFolderCursor(id, 'INBOX');
    const forced = JSON.parse((await authorizedSync({ accountId: id, forceInitial: true })).content[0].text);
    expect(forced).toMatchObject({ success: false, provider: 'imap' });
    expect(getFolderCursor(id, 'INBOX')).toEqual(cursor);
  });
  it('runs the CLI sync against the same store and reports only aggregate progress', async () => {
    server.append('Sent', 'via CLI');
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      for (let i = 0; i < 10; i++) { await runImapSync(id); if (JSON.parse(out.mock.calls.at(-1)![0]).caughtUp) break; }
      expect(JSON.parse(out.mock.calls.at(-1)![0])).toMatchObject({ accountId: id, caughtUp: true });
      expect(out.mock.calls.reduce((total, call) => total + JSON.parse(call[0]).messagesAdded, 0)).toBe(1);
      expect(JSON.stringify(out.mock.calls)).not.toContain('via CLI');
    } finally { out.mockRestore(); await initDatabase(); }
  });
  it('reports failed folder coverage through MCP and a nonzero one-shot CLI status', async () => {
    server.boxes.get('Sent')!.deny = true;
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined); const previousExit = process.exitCode;
    try {
      let failed;
      for (let i = 0; i < 10; i++) {
        const result = JSON.parse((await authorizedSync({ accountId: id })).content[0].text);
        if (!result.success) { failed = result; break; }
      }
      expect(failed).toMatchObject({ success: false, caughtUp: false,
        coverage: expect.arrayContaining([expect.objectContaining({ folderId: 'Sent', status: 'failed' })]) });
      resumeAccountSync(id); // Explicitly retry the same failure through the one-shot CLI.
      for (let i = 0; i < 10; i++) { await runImapSync(id); if (process.exitCode === 1) break; }
      expect(process.exitCode).toBe(1);
    } finally { process.exitCode = previousExit; output.mockRestore(); server.boxes.get('Sent')!.deny = false; await initDatabase(); resumeAccountSync(id); }
  });
  it('rejects unsafe profile files and invalid limits without connecting', async () => {
    const unsafe = join(directory, 'unsafe.json'); writeFileSync(unsafe, '{}', { mode: 0o644 });
    // The process umask is private, so deliberately make this fixture world-readable.
    const { chmodSync } = await import('node:fs'); chmodSync(unsafe, 0o644);
    await expect(registerImapAccount(unsafe)).rejects.toThrow('Invalid private IMAP profile');
    await expect(runImapSync(NaN)).rejects.toThrow('positive account ID');
    await initDatabase();
  });
  it('CLI watch exits on SIGTERM and removes its signal handlers before closing storage', async () => {
    const initialTermListeners = process.listenerCount('SIGTERM');
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const watching = runImapSync(id, true);
    try {
      await vi.waitFor(() => expect(output).toHaveBeenCalled(), { timeout: 2000, interval: 10 });
    } finally {
      process.emit('SIGTERM'); await watching; output.mockRestore(); await initDatabase();
    }
    expect(process.listenerCount('SIGTERM')).toBe(initialTermListeners);
    await vi.waitFor(() => expect(server.connections()).toBe(0), { timeout: 500, interval: 10 });
  });
  it('terminates watch on revocation before opening another IMAP connection', async () => {
    const { writeAccessTokenFile } = await import('../security/credential-file.js');
    const credential = issueAccessGrant({ label: 'revoked watch fixture', accountIds: [id], capabilities: ['read', 'sync'] });
    const file = join(directory, 'revoking-watch.token'); writeAccessTokenFile(file, credential.token);
    const previous = process.env.INTENTMAIL_ACCESS_TOKEN_FILE; process.env.INTENTMAIL_ACCESS_TOKEN_FILE = file;
    const output = vi.spyOn(console, 'log').mockImplementation(() => { revokeAccessGrant(credential.grant.id); });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const initialTermListeners = process.listenerCount('SIGTERM');
    try {
      await expect(runImapSync(id, true)).rejects.toThrow('Access denied');
      expect(output).toHaveBeenCalledTimes(1);
      expect(errors).toHaveBeenCalledWith('IMAP_COLLECTOR_ACCESS_DENIED');
      expect(errors.mock.calls.flat()).not.toContain('IMAP_COLLECTOR_RETRY');
    } finally {
      process.env.INTENTMAIL_ACCESS_TOKEN_FILE = previous; output.mockRestore(); errors.mockRestore(); await initDatabase();
    }
    expect(process.listenerCount('SIGTERM')).toBe(initialTermListeners);
    await vi.waitFor(() => expect(server.connections()).toBe(0), { timeout: 500, interval: 10 });
  });

  it('disconnects collection while keeping the local archive and IMAP profile', async () => {
    const archiveCount = (getDatabase().prepare('SELECT COUNT(*) count FROM emails WHERE account_id=?').get(id) as { count: number }).count;
    const credential = issueAccessGrant({ label: 'disconnect owner fixture', accountIds: [id], capabilities: ['read', 'manage-accounts'] });
    const { writeAccessTokenFile } = await import('../security/credential-file.js');
    const previousTokenFile = process.env.INTENTMAIL_ACCESS_TOKEN_FILE;
    process.env.INTENTMAIL_ACCESS_TOKEN_FILE = join(directory, 'disconnect-owner.token');
    writeAccessTokenFile(process.env.INTENTMAIL_ACCESS_TOKEN_FILE, credential.token);
    const output: string[] = [];
    const outputSpy = vi.spyOn(console, 'log').mockImplementation((message: string) => { output.push(message); });
    try { await retention(id, 'disconnect'); }
    finally { outputSpy.mockRestore(); process.env.INTENTMAIL_ACCESS_TOKEN_FILE = previousTokenFile; await initDatabase(); }
    expect(JSON.parse(output[0])).toMatchObject({ disconnectedAt: expect.any(Number), localArchiveRetained: true });
    expect((getDatabase().prepare('SELECT COUNT(*) count FROM emails WHERE account_id=?').get(id) as { count: number }).count).toBe(archiveCount);
    expect(getDatabase().prepare('SELECT 1 FROM imap_profiles WHERE account_id=?').get(id)).toBeTruthy();
  });
});

const authorizedSync = (args: { accountId: number; [key: string]: unknown }) => {
  const credential = issueAccessGrant({ label: 'collector fixture', accountIds: [args.accountId], capabilities: ['read', 'sync'] });
  return withAccessToken(credential.token, () => mailSyncTool.handler(args));
};
