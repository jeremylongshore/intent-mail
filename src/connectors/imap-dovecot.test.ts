import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ImapFlow } from 'imapflow';
import { dovecotServer, DOVECOT_PASSWORD } from '../../tests/helpers/dovecot.js';
import { rawMessage } from '../../tests/helpers/imap-server.js';

// Dedicated CI job opts in. Never silently replace Dovecot with a protocol mock.
const enabled = process.env.INTENTMAIL_DOVECOT_TEST === '1';
describe.skipIf(!enabled).each([true, false])('Dovecot 2.4.5 archive qualification (IDLE/CONDSTORE=%s)', extensions => {
  let directory = ''; const mask = process.umask();
  let server: Awaited<ReturnType<typeof dovecotServer>>;
  let database: typeof import('../storage/database.js');
  let storage: typeof import('../storage/services/account-storage.js');
  let profiles: typeof import('../storage/services/imap-profile.js');
  let folders: typeof import('../storage/services/folder-state.js');
  let sync: typeof import('./imap-sync.js');
  let access: typeof import('../security/access.js');
  let sequence = 0;
  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), 'intentmail-dovecot-db-'));
    process.env.INTENTMAIL_DB_PATH = join(directory, 'mail.db'); process.env.INTENTMAIL_DOVECOT_PASSWORD = DOVECOT_PASSWORD;
    server = await dovecotServer(extensions); expect(server.version()).toBe('2.4.5 (0cbb641)');
    database = await import('../storage/database.js'); await database.initDatabase();
    (await import('../storage/migrations.js')).runMigrations();
    storage = await import('../storage/services/account-storage.js'); profiles = await import('../storage/services/imap-profile.js');
    folders = await import('../storage/services/folder-state.js'); sync = await import('./imap-sync.js'); access = await import('../security/access.js');
  }, 60000);
  afterAll(async () => { database?.closeDatabase(); if (server) await server.close(); process.umask(mask); if (directory) rmSync(directory, { recursive: true, force: true }); });
  async function fixture(options: Record<string, unknown> = {}) {
    const user = `synthetic-${++sequence}@example.invalid`;
    const account = storage.createAccount({ provider: 'imap' as never, email: user });
    const { approveFixtureAccount } = await import('../../tests/helpers/account-permissions.js'); approveFixtureAccount(account.id, 'archive');
    const connection = { host: '127.0.0.1', port: server.port, tls: 'implicit', user,
      password: { kind: 'env', name: 'INTENTMAIL_DOVECOT_PASSWORD' }, readOnly: true, ca: server.ca };
    profiles.saveImapProfile(account.id, connection, options);
    const grant = access.issueAccessGrant({ label: 'synthetic archive', accountIds: [account.id], capabilities: ['read', 'sync'] });
    const run = () => access.withAccessToken(grant.token, () => access.withAccount(account.id, () => sync.syncImapAccount(account.id)));
    const finish = async () => {
      for (let i = 0; i < 50; i++) { const result = await run(); expect(result.coverage.filter(f => f.status === 'failed')).toEqual([]); if (result.caughtUp) return result; }
      throw new Error('Dovecot archive did not complete bounded cycle');
    };
    // Only this synthetic setup client mutates mail. Collector traffic uses a separate observed TLS proxy.
    const admin = new ImapFlow({ host: '127.0.0.1', port: server.directPort, secure: true, tls: { ca: server.ca },
      auth: { user, pass: DOVECOT_PASSWORD }, logger: false, disableAutoIdle: true });
    admin.on('error', () => admin.close()); await admin.connect();
    expect(admin.capabilities.has('IDLE')).toBe(extensions); expect(admin.capabilities.has('CONDSTORE')).toBe(extensions);
    const rows = () => database.getDatabase().prepare('SELECT id,subject,flags FROM emails WHERE account_id=? ORDER BY id').all(account.id);
    const snapshot = async (folder: string) => {
      const lock = await admin.getMailboxLock(folder, { readOnly: true });
      try { return (await admin.fetchAll('1:*', { uid: true, flags: true })).map(m => ({ uid: m.uid, flags: [...m.flags!].sort() })); }
      finally { lock.release(); }
    };
    return { account, admin, run, finish, rows, snapshot, connection, grant };
  }
  it('qualifies localized Sent, nested and renamed folders, copied messages, flags and expunges over real TLS', async () => {
    const f = await fixture({ folderSelection: { exclude: ['Excluded'] } });
    try {
      await f.admin.mailboxCreate('Projects/Old'); await f.admin.mailboxCreate('Copies'); await f.admin.mailboxCreate('Excluded');
      await f.admin.append('INBOX', rawMessage('shared original'));
      await f.admin.append('Gesendet', rawMessage('localized sent'));
      await f.admin.append('Projects/Old', rawMessage('project original'));
      await f.admin.append('Excluded', rawMessage('outside selected scope'));
      const lock = await f.admin.getMailboxLock('INBOX');
      try { await f.admin.messageCopy('1:*', 'Copies'); } finally { lock.release(); }
      const initial = await f.snapshot('INBOX');
      const first = await f.finish();
      expect(first.coverage).toEqual(expect.arrayContaining([
        expect.objectContaining({ folderId: 'Gesendet', status: 'complete' }),
        expect.objectContaining({ folderId: 'Projects/Old', status: 'complete' }),
        expect.objectContaining({ folderId: 'Excluded', status: 'excluded' }),
      ]));
      expect(f.rows()).toHaveLength(4); expect(await f.snapshot('INBOX')).toEqual(initial);
      expect(database.getDatabase().prepare('SELECT role FROM mail_folders WHERE account_id=? AND folder_id=?').get(f.account.id, 'Gesendet')).toEqual({ role: 'sent' });
      const inboxLock = await f.admin.getMailboxLock('INBOX');
      try { await f.admin.messageFlagsAdd(String(initial[0].uid), ['\\Seen', '\\Flagged', 'ProjectBlue'], { uid: true }); }
      finally { inboxLock.release(); }
      const copyLock = await f.admin.getMailboxLock('Copies');
      try { await f.admin.messageDelete('1:*'); } finally { copyLock.release(); }
      await f.admin.mailboxRename('Projects/Old', 'Projects/Renamed');
      const flags = await f.snapshot('INBOX'); const before = server.commands.length;
      const changed = await f.finish(); expect(changed.messagesDeleted).toBe(1);
      expect(await f.snapshot('INBOX')).toEqual(flags);
      expect(f.rows()).toHaveLength(5); // Copy and old folder provenance survive; no logical deduplication is claimed.
      expect(changed.coverage).toContainEqual(expect.objectContaining({ folderId: 'Projects/Old', status: 'missing' }));
      expect(changed.coverage).toContainEqual(expect.objectContaining({ folderId: 'Projects/Renamed', status: 'complete' }));
      const source = database.getDatabase().prepare('SELECT provider_flags,present FROM message_sources WHERE account_id=? AND folder_id=?').get(f.account.id, 'INBOX');
      expect(source).toEqual({ provider_flags: JSON.stringify(flags[0].flags), present: 1 });
      expect(server.commands.slice(before).filter(c => c.verb === 'UID FETCH' && c.args.includes('BODY.PEEK['))).toHaveLength(1); // New folder identity only.
    } finally { await f.admin.logout(); }
  }, 30000);
  it('resumes bounded pages after database restart and preserves both UIDVALIDITY generations', async () => {
    const f = await fixture({ maxPages: 1, pageSize: 1, folderSelection: { include: ['Reset'] } });
    try {
      await f.admin.mailboxCreate('Reset'); await f.admin.append('Reset', rawMessage('old one')); await f.admin.append('Reset', rawMessage('old two'));
      expect((await f.run()).caughtUp).toBe(false);
      const first = folders.getFolderCursor(f.account.id, 'Reset')!;
      database.closeDatabase(); await database.initDatabase(); expect(folders.getFolderCursor(f.account.id, 'Reset')).toEqual(first);
      await f.finish(); expect(f.rows()).toHaveLength(2);
      await f.admin.mailboxDelete('Reset'); await f.admin.mailboxCreate('Reset'); await f.admin.append('Reset', rawMessage('new generation'));
      await f.finish(); expect(f.rows()).toHaveLength(3);
      const after = folders.getFolderCursor(f.account.id, 'Reset')!.cursor;
      expect(after.kind).toBe('imap'); if (after.kind !== 'imap' || first.cursor.kind !== 'imap') throw new Error('Unexpected cursor');
      expect(after.uidValidity).not.toBe(first.cursor.uidValidity);
      expect(database.getDatabase().prepare('SELECT present,COUNT(*) n FROM message_sources WHERE account_id=? GROUP BY present ORDER BY present').all(f.account.id))
        .toEqual([{ present: 0, n: 2 }, { present: 1, n: 1 }]);
    } finally { await f.admin.logout(); }
  }, 30000);
  it('never sends mailbox mutations from archive credentials and preserves account-scoped coverage', async () => {
    const f = await fixture();
    try {
      const { imapCoverage } = await import('../storage/services/imap-state.js');
      await f.finish();
      const { allTools } = await import('../mcp/registry.js');
      const tool = allTools.find(t => t.definition.name === 'mail_sync')!;
      const response = await access.withAccessToken(f.grant.token, () => tool.handler({ accountId: f.account.id, maxMessages: 1 }));
      const output = JSON.parse(response.content[0].text);
      expect(output).toMatchObject({ success: true, caughtUp: true, coverage: expect.arrayContaining([expect.objectContaining({ folderId: 'Gesendet', status: 'complete' })]) });
      await expect(access.withAccessToken(f.grant.token, () => access.withAccount(f.account.id, async () => imapCoverage(f.account.id - 1)))).rejects.toThrow('Access denied');
      expect(server.commands.some(c => c.verb === 'EXAMINE')).toBe(true);
      expect(server.commands.some(c => /^(SELECT|STORE|UID STORE|MOVE|UID MOVE|COPY|UID COPY|APPEND|EXPUNGE|UID EXPUNGE|CREATE|DELETE|RENAME|CLOSE)$/.test(c.verb))).toBe(false);
      expect(server.commands.filter(c => c.verb === 'UID FETCH' && /BODY/.test(c.args)).every(c => c.args.includes('BODY.PEEK['))).toBe(true);
    } finally { await f.admin.logout(); }
  }, 30000);
});
