import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { imapServer, testTls } from '../../tests/helpers/imap-server.js';

const directory = mkdtempSync(join(tmpdir(), 'intentmail-imap-entry-'));
const oldMask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(directory, 'state', 'mail.db');
process.env.TEST_SYNC_PASSWORD = 'synthetic-password';
const { approveFixtureAccount } = await import('../../tests/helpers/account-permissions.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../storage/database.js');
const { registerImapAccount, runImapSync } = await import('../cli/commands/imap.js');
const { issueAccessGrant, revokeAccessGrant, withAccessToken } = await import('../security/access.js');
const { readContentPolicy } = await import('../security/content-policy.js');
const { mailSyncTool } = await import('../mcp/tools/mail-sync.js');
const { getFolderCursor } = await import('../storage/services/folder-state.js');
const { resumeAccountSync } = await import('../sync/schedule.js');
let cert: ReturnType<typeof testTls>;
let server: Awaited<ReturnType<typeof imapServer>>;
let id: number;
beforeAll(async () => {
  cert = testTls(); server = await imapServer(cert);
  const profile = { connection: { host: '127.0.0.1', port: server.port, tls: 'implicit', user: 'entry@example.test',
    password: { kind: 'env', name: 'TEST_SYNC_PASSWORD' }, ca: cert.cert.toString() }, sync: { pageSize: 1, maxPages: 1 } };
  const path = join(directory, 'profile.json'); writeFileSync(path, JSON.stringify(profile), { mode: 0o600 });
  id = await registerImapAccount(path);
  expect(await registerImapAccount(path)).toBe(id);
  await initDatabase();
  const { writeAccessTokenFile } = await import('../security/credential-file.js');
  const credential = issueAccessGrant({ label: 'CLI collector fixture', accountIds: [id], capabilities: ['read', 'sync'] });
  process.env.INTENTMAIL_ACCESS_TOKEN_FILE = join(directory, 'collector.token');
  writeAccessTokenFile(process.env.INTENTMAIL_ACCESS_TOKEN_FILE, credential.token);
});
afterAll(async () => { closeDatabase(); await server.close(); cert.cleanup(); process.umask(oldMask); rmSync(directory, { recursive: true, force: true }); });

describe('IMAP CLI and MCP', () => {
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
    await expect(registerImapAccount(unsafe)).rejects.toThrow('IMAP registration failed');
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
});

const authorizedSync = (args: { accountId: number; [key: string]: unknown }) => {
  const credential = issueAccessGrant({ label: 'collector fixture', accountIds: [args.accountId], capabilities: ['read', 'sync'] });
  return withAccessToken(credential.token, () => mailSyncTool.handler(args));
};
