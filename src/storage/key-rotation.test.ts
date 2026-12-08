import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root = mkdtempSync(join(tmpdir(), 'intentmail-rekey-')); const mask = process.umask();
const databasePath = join(root, 'archive', 'mail.db');
const escrow = join(root, 'escrow'); mkdirSync(escrow, { mode: 0o700 });
const oldFile = join(root, 'old.key'); const nextFile = join(root, 'next.key'); const nextRef = join(root, 'next.json');
process.env.INTENTMAIL_DB_PATH = databasePath;
delete process.env.INTENTMAIL_MASTER_KEY;
process.env.INTENTMAIL_MASTER_KEY_FILE = oldFile;
const { initDatabase, getDatabase, closeDatabase } = await import('./database.js');
const { runMigrations } = await import('./migrations.js');
const { createArchiveKeyFile, rotateArchiveKey } = await import('./key-rotation.js');
const { getMasterKey, decryptToken, encryptToken } = await import('./token-crypto.js');
const { createAccount, getAccountById, updateTokens } = await import('./services/account-storage.js');
const { issueAccessGrant, withAccessToken } = await import('../security/access.js');
let backup: string;
beforeAll(async () => {
  createArchiveKeyFile(oldFile); createArchiveKeyFile(nextFile);
  copyFileSync(oldFile, join(escrow, 'old.key')); chmodSync(join(escrow, 'old.key'), 0o600);
  writeFileSync(nextRef, JSON.stringify({ kind: 'file', path: nextFile }), { mode: 0o600 });
  await initDatabase(); runMigrations();
  for (const email of ['one@example.invalid', 'two@example.invalid']) createAccount({ provider: 'gmail' as never, email,
    tokens: { accessToken: 'ACCESS_CANARY', refreshToken: 'REFRESH_CANARY', expiresAt: '2099-01-01' } });
  getDatabase().exec("INSERT INTO emails(account_id,provider_message_id,from_address,to_addresses,subject,date) VALUES(1,'fixture','sender@example.invalid','[]','preserved mail','2026-01-01')");
  getDatabase().prepare(`INSERT INTO oauth_sessions(id,state_hash,principal,provider,profile,redirect_uri,verifier,status,expires_at)
    VALUES('synthetic-session','synthetic-state','owner','gmail','archive','http://127.0.0.1:3000/oauth/callback',?,'pending',?)`).run(encryptToken('SYNTHETIC_PKCE_CANARY'), Date.now() + 300000);
  backup = join(root, 'archive-backup.db'); await getDatabase().backup(backup); chmodSync(backup, 0o600);
});
afterAll(() => { closeDatabase(); process.umask(mask); delete process.env.INTENTMAIL_MASTER_KEY_FILE; rmSync(root, { recursive: true, force: true }); });
const tokens = () => getDatabase().prepare('SELECT id,access_token,refresh_token FROM accounts ORDER BY id').all();
describe('archive key lifecycle', () => {
  it('does not overwrite keys and fails closed on loss, unsafe permissions and a wrong key without cache reset', () => {
    const original = readFileSync(oldFile);
    expect(() => createArchiveKeyFile(oldFile)).toThrow(); expect(readFileSync(oldFile)).toEqual(original);
    getMasterKey(); unlinkSync(oldFile);
    expect(() => getAccountById(1, true)).toThrow('Archive key'); expect(existsSync(oldFile)).toBe(false);
    writeFileSync(oldFile, original, { mode: 0o600 }); chmodSync(oldFile, 0o644); expect(() => getMasterKey()).toThrow('Archive key');
    chmodSync(oldFile, 0o600); writeFileSync(oldFile, 'b'.repeat(64)); expect(() => getMasterKey()).toThrow('Archive key');
    copyFileSync(join(escrow, 'old.key'), oldFile);
    expect(getAccountById(1, true)?.tokens?.accessToken).toBe('ACCESS_CANARY');
  });
  it('rolls back every ciphertext and key binding if any account update fails', () => {
    const before = tokens(); const binding = getDatabase().prepare('SELECT * FROM credential_key_state').all();
    getDatabase().exec("CREATE TRIGGER abort_rekey BEFORE UPDATE OF access_token ON accounts WHEN OLD.id=2 BEGIN SELECT RAISE(ABORT,'injected failure'); END;");
    expect(() => rotateArchiveKey(nextRef)).toThrow('injected failure');
    expect(getDatabase().prepare("SELECT status FROM oauth_sessions WHERE id='synthetic-session'").get()).toEqual({ status: 'pending' });
    expect(tokens()).toEqual(before); expect(getDatabase().prepare('SELECT * FROM credential_key_state').all()).toEqual(binding);
    expect(getAccountById(1, true)?.tokens?.refreshToken).toBe('REFRESH_CANARY');
    getDatabase().exec('DROP TRIGGER abort_rekey');
  });
  it('restricts rotation to the OS owner, rotates atomically and refuses stale-key reads and writes', async () => {
    const grant = issueAccessGrant({ label: 'remote admin fixture', accountIds: [1], capabilities: ['read', 'manage-accounts'] });
    await expect(withAccessToken(grant.token, () => rotateArchiveKey(nextRef))).rejects.toThrow('local OS owner');
    const before = tokens();
    expect(rotateArchiveKey(nextRef)).toEqual({ accounts: 2, rotated: true, restartRequired: true });
    expect(tokens()).not.toEqual(before);
    expect(getDatabase().prepare("SELECT status,verifier FROM oauth_sessions WHERE id='synthetic-session'").get()).toEqual({ status: 'expired', verifier: null });
    expect(() => getAccountById(1, true)).toThrow('Archive key');
    expect(() => updateTokens({ accountId: 1, tokens: { accessToken: 'STALE', refreshToken: 'STALE', expiresAt: '2099-01-01' } })).toThrow('Archive key');
    process.env.INTENTMAIL_MASTER_KEY_FILE = nextFile;
    closeDatabase(); await initDatabase(); runMigrations();
    for (const id of [1, 2]) expect(getAccountById(id, true)?.tokens).toMatchObject({ accessToken: 'ACCESS_CANARY', refreshToken: 'REFRESH_CANARY' });
    expect(getDatabase().prepare('SELECT subject FROM emails').all()).toEqual([{ subject: 'preserved mail' }]);
    expect(JSON.stringify(tokens())).not.toContain('CANARY');
    expect(() => decryptToken('enc:v2:invalid')).toThrow('Archive key');
  });
  it('recovers a pre-rotation archive with its separately escrowed key and rejects the replacement key', async () => {
    closeDatabase(); copyFileSync(backup, databasePath);
    await initDatabase(); runMigrations();
    expect(() => getAccountById(1, true)).toThrow('Archive key');
    process.env.INTENTMAIL_MASTER_KEY_FILE = join(escrow, 'old.key');
    expect(getAccountById(1, true)?.tokens?.accessToken).toBe('ACCESS_CANARY');
    expect(getDatabase().prepare('SELECT COUNT(*) AS n FROM emails').get()).toEqual({ n: 1 });
  });
});
