import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { AccountBackend, EmailProvider, requireBackendCapability } from '../types/account.js';

const temp = mkdtempSync(join(tmpdir(), 'intentmail-model-'));
const oldMask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(temp, 'mail.db');
process.env.INTENTMAIL_MASTER_KEY = 'e'.repeat(64);
const { initDatabase, getDatabase, closeDatabase } = await import('./database.js');
const { runMigrations, getCurrentVersion, getMigrationHistory } = await import('./migrations.js');
const { createAccount, getAccountById, getAccountByEmail } = await import('./services/account-storage.js');
const { restorePreUpgradeDatabase } = await import('./services/archive-snapshot.js');
const { encryptToken } = await import('./token-crypto.js');
const { getProviderClientForAccount } = await import('../connectors/provider-client.js');
const { issueAccessGrant, withAccessToken } = await import('../security/access.js');
const { mailListAccountsTool } = await import('../mcp/tools/mail-list-accounts.js');
const {
  upsertFolder, listFolders, getFolderCursor, commitFolderPage, upsertMessageSource, listMessageSources,
} = await import('./services/folder-state.js');

let tokenCiphertext: string;
let legacyChecksums: string[];
beforeAll(async () => {
  await initDatabase();
  const db = getDatabase();
  db.exec(readFileSync(new URL('./fixtures/v0.5.1-schema.sql', import.meta.url), 'utf8'));
  tokenCiphertext = encryptToken('synthetic-access');
  db.prepare(`INSERT INTO accounts (id, provider, email, access_token, refresh_token, token_expires_at, token_enc_version, last_history_id)
    VALUES (1, 'gmail', 'legacy@example.invalid', ?, ?, '2099-01-01', 1, '123')`)
    .run(tokenCiphertext, encryptToken('synthetic-refresh'));
  db.exec(`
    INSERT INTO accounts (id, provider, email, delta_token) VALUES (2, 'outlook', 'graph@example.invalid', 'legacy-delta');
    INSERT INTO accounts (id, provider, email) VALUES (100, 'gmail', 'removed@example.invalid');
    DELETE FROM accounts WHERE id = 100;
    INSERT INTO emails (id, account_id, provider_message_id, from_address, to_addresses, subject, body_text, date)
      VALUES (1, 1, 'original', 'sender@example.invalid', '[]', 'Keep me', 'synthetic archive', '2026-01-01');
    INSERT INTO attachments (id, email_id, filename, mime_type, size_bytes) VALUES (1, 1, 'fixture.txt', 'text/plain', 7);
    INSERT INTO rules (account_id, name, trigger, conditions, actions) VALUES (1, 'retained', 'manual', '[]', '[]');
    CREATE INDEX custom_account_display ON accounts(display_name);
    CREATE VIEW account_message_counts AS SELECT a.id, COUNT(e.id) AS total FROM accounts a LEFT JOIN emails e ON a.id=e.account_id GROUP BY a.id;
    CREATE TABLE migration_trigger_receipts (account_id INTEGER);
    CREATE TRIGGER custom_account_trigger AFTER INSERT ON accounts BEGIN INSERT INTO migration_trigger_receipts VALUES (NEW.id); END;
  `);
  legacyChecksums = getMigrationHistory().map((m) => m.checksum);
  expect(getCurrentVersion()).toBe(6);
  // The historical UPDATE trigger leaves old FTS terms behind. Upgrade must
  // rebuild the index as well as replace the triggers, without rewriting v1.
  db.exec("UPDATE emails SET subject='replacementsubject' WHERE id=1");
  expect(db.prepare("SELECT rowid FROM emails_fts WHERE emails_fts MATCH 'Keep'").all()).toEqual([{ rowid: 1 }]);
  runMigrations();
});
afterEach(() => vi.unstubAllGlobals());
afterAll(() => { closeDatabase(); process.umask(oldMask); rmSync(temp, { recursive: true, force: true }); });

describe('v0.5.1 account migration', () => {
  it('creates and verifies a private pre-upgrade snapshot before changing the legacy schema', () => {
    const snapshots = readdirSync(join(temp, 'migration-snapshots')).filter(name => name.endsWith('.db.json'));
    expect(snapshots).toHaveLength(1);
    const manifest = JSON.parse(readFileSync(join(temp, 'migration-snapshots', snapshots[0]!), 'utf8')) as {
      fromVersion: number; toVersion: number; databaseSnapshot: string; databaseSha256: string; integrity: string; scope: string;
    };
    expect(manifest).toMatchObject({ fromVersion: 6, toVersion: 36, integrity: 'ok' });
    expect(manifest.scope).toContain('database only');
    expect(manifest.databaseSha256).toMatch(/^[a-f0-9]{64}$/);
    const backup = new Database(manifest.databaseSnapshot, { readonly: true, fileMustExist: true });
    try {
      expect(backup.prepare('SELECT COUNT(*) AS count FROM emails').get()).toEqual({ count: 1 });
      expect(backup.prepare('SELECT MAX(version) AS version FROM migrations').get()).toEqual({ version: 6 });
      expect(backup.pragma('integrity_check', { simple: true })).toBe('ok');
    } finally { backup.close(); }
  });

  it('rolls back only the private pre-upgrade database and preserves the upgraded archive', () => {
    const directory = join(temp, 'migration-snapshots');
    const manifest = join(directory, readdirSync(directory).find(name => name.endsWith('.db.json'))!);
    const parent = mkdtempSync(join(tmpdir(), 'intentmail-rollback-'));
    const target = join(parent, 'legacy');
    try {
      expect(() => restorePreUpgradeDatabase(manifest, target, 7)).toThrow('version or filename mismatch');
      expect(restorePreUpgradeDatabase(manifest, target, 6)).toMatchObject({ scope: 'database-only', schemaVersion: 6 });
      const old = new Database(join(target, 'intentmail.db'), { fileMustExist: true });
      try {
        expect(old.prepare('SELECT last_history_id,access_token FROM accounts WHERE id=1').get())
          .toEqual({ last_history_id: '123', access_token: tokenCiphertext });
        expect(old.prepare('SELECT subject FROM emails WHERE id=1').pluck().get()).toBe('replacementsubject');
        old.prepare('UPDATE accounts SET last_history_id=? WHERE id=1').run('124');
      } finally { old.close(); }
      expect(getDatabase().prepare('SELECT last_history_id FROM accounts WHERE id=1').pluck().get()).toBe('123');
      expect(() => restorePreUpgradeDatabase(manifest, target, 6)).toThrow(/EEXIST/);
      const relocated = join(parent, basename(manifest));
      copyFileSync(manifest, relocated);
      copyFileSync(manifest.slice(0, -5), relocated.slice(0, -5));
      const altered = new Database(relocated.slice(0, -5));
      altered.prepare("UPDATE accounts SET last_history_id='different' WHERE id=1").run();
      altered.close();
      const rejected = join(parent, 'rejected');
      expect(() => restorePreUpgradeDatabase(relocated, rejected, 6)).toThrow('digest mismatch');
      expect(existsSync(rejected)).toBe(false);
      // Pre-digest manifests remain recoverable after full schema and SQLite checks.
      const historical = JSON.parse(readFileSync(manifest, 'utf8'));
      delete historical.databaseSha256;
      writeFileSync(relocated, JSON.stringify(historical));
      copyFileSync(manifest.slice(0, -5), relocated.slice(0, -5));
      expect(restorePreUpgradeDatabase(relocated, rejected, 6).schemaVersion).toBe(6);
    } finally { rmSync(parent, { recursive: true, force: true }); }
  });

  it('preserves tokens, mail, references, custom objects, counters and historical checksums', () => {
    runMigrations();
    const db = getDatabase();
    expect(getCurrentVersion()).toBe(36);
    expect(db.prepare('SELECT * FROM message_group_dirty').all()).toEqual([{ account_id: 1, email_id: 1 }]);
    expect(getMigrationHistory().slice(0, 6).map((m) => m.checksum)).toEqual(legacyChecksums);
    expect(db.prepare("SELECT rowid FROM emails_fts WHERE emails_fts MATCH 'Keep'").all()).toEqual([]);
    expect(db.prepare("SELECT rowid FROM emails_fts WHERE emails_fts MATCH 'replacementsubject'").all()).toEqual([{ rowid: 1 }]);
    expect(() => db.exec("INSERT INTO emails_fts(emails_fts,rank) VALUES('integrity-check',1)")).not.toThrow();
    expect(getAccountById(1, true)).toMatchObject({ backend: AccountBackend.GMAIL_API, tokens: { accessToken: 'synthetic-access' }, syncState: { lastHistoryId: '123' } });
    expect(db.prepare('SELECT access_token FROM accounts WHERE id=1').get()).toEqual({ access_token: tokenCiphertext });
    expect(getAccountById(2)).toMatchObject({ backend: AccountBackend.MICROSOFT_GRAPH, syncState: { deltaToken: 'legacy-delta' } });
    for (const table of ['emails', 'attachments', 'rules']) {
      expect(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 1 });
    }
    expect(db.prepare('SELECT * FROM account_message_counts WHERE id=1').get()).toEqual({ id: 1, total: 1 });
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='custom_account_display'").get()).toBeDefined();
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    const created = createAccount({ provider: EmailProvider.IMAP, email: 'imap@example.invalid' });
    expect(created.id).toBeGreaterThan(100);
    expect(created.backend).toBe(AccountBackend.IMAP);
    expect(created.tokens).toBeUndefined();
    expect(db.prepare('SELECT * FROM migration_trigger_receipts WHERE account_id=?').get(created.id)).toEqual({ account_id: created.id });
    expect(() => runMigrations()).not.toThrow();
  });

  it('keeps same-address IMAP and Workspace mail and credentials scoped to different account IDs', () => {
    const email = 'cutover@example.invalid';
    const old = createAccount({ provider: EmailProvider.IMAP, email });
    const workspace = createAccount({ provider: EmailProvider.GMAIL, email, tokens: {
      accessToken: 'synthetic-current', refreshToken: 'synthetic-refresh', expiresAt: '2099-01-01T00:00:00.000Z' } });
    expect(workspace.id).not.toBe(old.id);
    expect(getAccountByEmail(email, true, AccountBackend.IMAP)?.tokens).toBeUndefined();
    expect(getAccountByEmail(email, true, AccountBackend.GMAIL_API)?.tokens?.accessToken).toBe('synthetic-current');
    expect(() => getAccountByEmail(email)).toThrow('Select the account');
    expect(() => createAccount({ provider: EmailProvider.IMAP, email })).toThrow('already exists');
  });

  it('exposes adapter capabilities while keeping unsupported calls away from credentials/network', async () => {
    const imap = createAccount({ provider: EmailProvider.IMAP, email: 'unsupported@example.invalid' });
    // Unsupported calls must fail before even trying to decrypt a malformed secret.
    getDatabase().prepare(`UPDATE accounts SET access_token='enc:v1:malformed', refresh_token='enc:v1:malformed',
      token_expires_at='2099-01-01' WHERE id=?`).run(imap.id);
    expect(imap.capabilities).toEqual([]);
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    await expect(getProviderClientForAccount(imap.id, 'send')).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    expect(() => requireBackendCapability(AccountBackend.MICROSOFT_GRAPH, 'raw')).toThrow('does not implement');
    expect(() => requireBackendCapability(AccountBackend.GMAIL_API, 'draft')).not.toThrow();
    expect(() => requireBackendCapability(AccountBackend.MICROSOFT_GRAPH, 'draft')).not.toThrow();
    expect(() => requireBackendCapability(AccountBackend.IMAP, 'draft')).toThrow('does not implement');
    expect(fetch).not.toHaveBeenCalled();
    const credential = issueAccessGrant({ label: 'account discovery fixture', accountIds: [imap.id] });
    const output = JSON.parse((await withAccessToken(credential.token, () => mailListAccountsTool.handler({}))).content[0].text);
    expect(output.accounts.find((a: { id: number }) => a.id === imap.id)).toMatchObject({ backend: 'imap', capabilities: [] });
    expect(JSON.stringify(output)).not.toContain('synthetic-access');
  });

  it('rejects mismatched backends and OAuth tokens stored as IMAP passwords', () => {
    expect(() => createAccount({ provider: EmailProvider.IMAP, backend: AccountBackend.GMAIL_API, email: 'bad@example.invalid' })).toThrow();
    expect(() => createAccount({ provider: EmailProvider.GMAIL, email: 'no-token@example.invalid' })).toThrow('require tokens');
    expect(() => createAccount({ provider: EmailProvider.IMAP, email: 'password@example.invalid',
      tokens: { accessToken: 'password', refreshToken: 'password', expiresAt: '2099-01-01' } })).toThrow('secret reference');
  });
});

describe('atomic folder state and source identity', () => {
  let accountA: number;
  let accountB: number;
  beforeAll(() => {
    // Run independently when this describe is selected with a test-name filter.
    runMigrations();
    accountA = createAccount({ provider: EmailProvider.IMAP, email: 'a@example.invalid' }).id;
    accountB = createAccount({ provider: EmailProvider.IMAP, email: 'b@example.invalid' }).id;
    for (const accountId of [accountA, accountB]) {
      for (const folderId of ['INBOX', 'Sent']) upsertFolder({ accountId, folderId, displayName: folderId, selected: true });
      getDatabase().prepare(`INSERT INTO emails (account_id, provider_message_id, from_address, to_addresses, subject, date)
        VALUES (?, 'same-remote-id', 'sender@example.invalid', '[]', 'fixture', '2026-01-01')`).run(accountId);
    }
    commitFolderPage(accountA, 'INBOX', 0, { kind: 'imap', uidValidity: '1', lastUid: 10 }, () => undefined);
    commitFolderPage(accountA, 'Sent', 0, { kind: 'imap', uidValidity: '2', lastUid: 20 }, () => undefined);
    commitFolderPage(accountB, 'INBOX', 0, { kind: 'imap', uidValidity: '3', lastUid: 30 }, () => undefined);
  });

  it('keeps same-named folder cursors independent across accounts and folders', () => {
    expect(getFolderCursor(accountA, 'INBOX')?.cursor).toMatchObject({ lastUid: 10 });
    expect(getFolderCursor(accountA, 'Sent')?.cursor).toMatchObject({ lastUid: 20 });
    expect(getFolderCursor(accountB, 'INBOX')?.cursor).toMatchObject({ lastUid: 30 });
    expect(getFolderCursor(accountB, 'Sent')).toBeNull();
  });

  it('rolls back message writes and keeps the previous cursor when a page fails', () => {
    const old = getFolderCursor(accountA, 'INBOX');
    const email = getDatabase().prepare('SELECT id FROM emails WHERE account_id=?').get(accountA) as { id: number };
    const sources = listMessageSources(accountA, email.id);
    expect(() => commitFolderPage(accountA, 'INBOX', old?.revision ?? 0, { kind: 'imap', uidValidity: '1', lastUid: 99 }, () => {
      getDatabase().prepare("UPDATE emails SET subject='not committed' WHERE account_id=?").run(accountA);
      upsertMessageSource({ accountId: accountA, folderId: 'INBOX', epoch: '1', remoteId: '99', emailId: email.id, present: true });
      throw new Error('injected page failure');
    })).toThrow('injected page failure');
    expect(getFolderCursor(accountA, 'INBOX')).toEqual(old);
    expect(listMessageSources(accountA, email.id)).toEqual(sources);
    expect(getDatabase().prepare('SELECT subject FROM emails WHERE account_id=?').get(accountA)).toEqual({ subject: 'fixture' });
  });

  it('refuses stale page revisions before executing any writes', () => {
    const apply = vi.fn();
    let caught: unknown;
    try { commitFolderPage(accountA, 'INBOX', 0, { kind: 'imap', uidValidity: '1', lastUid: 99 }, apply); }
    catch (error) { caught = error; }
    expect(caught).toMatchObject({ code: 'CURSOR_CONFLICT' });
    expect(apply).not.toHaveBeenCalled();
  });

  it('commits a complete page and its source membership with the next revision', () => {
    upsertFolder({ accountId: accountA, folderId: 'Archive', displayName: 'Archive', selected: true });
    const page = commitFolderPage(accountA, 'Archive', 0, { kind: 'imap', uidValidity: '4', lastUid: 7 }, () => {
      const inserted = getDatabase().prepare(`INSERT INTO emails
        (account_id, provider_message_id, from_address, to_addresses, subject, date)
        VALUES (?, 'archive-page', 'sender@example.invalid', '[]', 'committed page', '2026-01-01')`).run(accountA);
      const emailId = Number(inserted.lastInsertRowid);
      upsertMessageSource({ accountId: accountA, folderId: 'Archive', epoch: '4', remoteId: '7', emailId, present: true });
      return emailId;
    });
    expect(page.revision).toBe(1);
    expect(getFolderCursor(accountA, 'Archive')).toMatchObject({ revision: 1, cursor: { lastUid: 7 } });
    expect(listMessageSources(accountA, page.result)).toEqual([
      { accountId: accountA, folderId: 'Archive', epoch: '4', remoteId: '7', emailId: page.result, present: true },
    ]);
    expect(getDatabase().prepare('SELECT subject FROM emails WHERE id=?').get(page.result)).toEqual({ subject: 'committed page' });
  });

  it('separates provider source membership from logical message IDs and rejects cross-account references', () => {
    const email = getDatabase().prepare('SELECT id FROM emails WHERE account_id=?').get(accountA) as { id: number };
    const source = { accountId: accountA, folderId: 'INBOX', epoch: '1', remoteId: '10', emailId: email.id, present: true };
    upsertMessageSource(source); upsertMessageSource(source);
    upsertMessageSource({ ...source, folderId: 'Sent' });
    upsertMessageSource({ ...source, epoch: '2' });
    expect(listMessageSources(accountA, email.id)).toHaveLength(3);
    expect(() => upsertMessageSource({ ...source, accountId: accountB })).toThrow('FOREIGN KEY');
    expect(listMessageSources(accountB, email.id)).toEqual([]);
    expect(() => upsertMessageSource({ ...source, epoch: '' })).toThrow('UIDVALIDITY');
  });

  it('refuses wrong-backend, inactive, unselected and asynchronous page operations', () => {
    const apply = vi.fn();
    expect(() => commitFolderPage(accountB, 'Sent', 0, { kind: 'gmail', historyId: '5' }, apply)).toThrow('backend');
    upsertFolder({ accountId: accountB, folderId: 'Hidden', displayName: 'Hidden', selected: false });
    expect(() => commitFolderPage(accountB, 'Hidden', 0, { kind: 'imap', uidValidity: '1', lastUid: 1 }, apply)).toThrow('unselected');
    expect(() => commitFolderPage(accountB, 'Sent', 0, { kind: 'imap', uidValidity: '1', lastUid: 1 }, async () => { apply(); })).toThrow('synchronous');
    getDatabase().prepare('UPDATE accounts SET is_active=0 WHERE id=?').run(accountB);
    expect(() => commitFolderPage(accountB, 'Sent', 0, { kind: 'imap', uidValidity: '1', lastUid: 1 }, apply)).toThrow('inactive');
    expect(apply).not.toHaveBeenCalled();
    expect(listFolders(accountB).find((f) => f.folderId === 'Hidden')?.selected).toBe(false);
  });

  it('persists cursor state through a process connection restart', async () => {
    const before = getFolderCursor(accountA, 'Sent'); closeDatabase(); await initDatabase();
    expect(getFolderCursor(accountA, 'Sent')).toEqual(before);
  });
});
