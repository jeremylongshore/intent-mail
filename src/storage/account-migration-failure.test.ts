import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

let temp: string;
let oldMask: number;
let storage: typeof import('./database.js');
let migrations: typeof import('./migrations.js');
beforeEach(async () => {
  vi.resetModules(); oldMask = process.umask();
  temp = mkdtempSync(join(tmpdir(), 'intentmail-migration-'));
  vi.stubEnv('INTENTMAIL_DB_PATH', join(temp, 'mail.db'));
  storage = await import('./database.js'); migrations = await import('./migrations.js');
  await storage.initDatabase();
  storage.getDatabase().exec(readFileSync(new URL('./fixtures/v0.5.1-schema.sql', import.meta.url), 'utf8'));
  storage.getDatabase().exec(`INSERT INTO accounts (id, provider, email, access_token)
    VALUES (1, 'gmail', 'synthetic@example.invalid', 'unchanged-token');`);
});
afterEach(() => {
  storage.closeDatabase(); process.umask(oldMask); vi.unstubAllEnvs();
  rmSync(temp, { recursive: true, force: true });
});

function expectLegacyIntact(): void {
  expect(migrations.getCurrentVersion()).toBe(6);
  expect(storage.getDatabase().prepare('SELECT access_token FROM accounts WHERE id=1').get()).toEqual({ access_token: 'unchanged-token' });
  expect(storage.getDatabase().pragma('foreign_keys', { simple: true })).toBe(1);
  const columns = storage.getDatabase().pragma('table_info(accounts)') as Array<{ name: string }>;
  expect(columns.some((c) => c.name === 'backend')).toBe(false);
}

describe('account table rebuild rollback', () => {
  it('rolls back a late schema collision and succeeds on a safe retry', () => {
    storage.getDatabase().exec('CREATE TABLE mail_folders (unrelated INTEGER)');
    expect(() => migrations.runMigrations()).toThrow('already exists');
    expectLegacyIntact();
    storage.getDatabase().exec('DROP TABLE mail_folders');
    migrations.runMigrations();
    expect(migrations.getCurrentVersion()).toBe(31);
    expect(storage.getDatabase().pragma('foreign_key_check')).toEqual([]);
    expect(storage.getDatabase().prepare('SELECT access_token FROM accounts WHERE id=1').get()).toEqual({ access_token: 'unchanged-token' });
  });

  it('refuses existing broken references instead of deleting orphaned mail', () => {
    const db = storage.getDatabase();
    db.pragma('foreign_keys=OFF');
    db.exec(`INSERT INTO emails (account_id, provider_message_id, from_address, to_addresses, subject, date)
      VALUES (999, 'orphan', 'sender@example.invalid', '[]', 'preserve evidence', '2026-01-01')`);
    db.pragma('foreign_keys=ON');
    expect(() => migrations.runMigrations()).toThrow('broken references');
    expectLegacyIntact();
    expect(db.prepare('SELECT COUNT(*) AS count FROM emails').get()).toEqual({ count: 1 });
  });

  it('cannot silently disable foreign keys inside an outer transaction', () => {
    expect(() => storage.getDatabase().transaction(() => migrations.runMigrations())()).toThrow('another transaction');
    expectLegacyIntact();
  });

  it('still rejects modified historical migration checksums', () => {
    storage.getDatabase().exec("UPDATE migrations SET checksum='tampered' WHERE version=1");
    expect(() => migrations.runMigrations()).toThrow('checksum mismatch');
    expectLegacyIntact();
  });

  it('rejects a newer archive schema without applying older migrations', () => {
    migrations.runMigrations();
    const future = migrations.getCurrentVersion() + 1;
    storage.getDatabase().prepare(`INSERT INTO migrations (version,name,checksum) VALUES (?,'future','fixture')`).run(future);
    expect(() => migrations.runMigrations()).toThrow(/newer than this application supports/);
    expect(migrations.getCurrentVersion()).toBe(future);
    expect(storage.getDatabase().pragma('table_info(accounts)')).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'backend' }),
    ]));
  });

  it('rejects incomplete migration history instead of applying later versions over it', () => {
    migrations.runMigrations();
    storage.getDatabase().prepare('DELETE FROM migrations WHERE version=3').run();
    expect(() => migrations.runMigrations()).toThrow(/history is incomplete: expected v3, found v4/);
    expect(storage.getDatabase().prepare('SELECT COUNT(*) AS count FROM migrations WHERE version=4').get()).toEqual({ count: 1 });
  });
});
