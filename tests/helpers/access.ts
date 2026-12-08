/** Synthetic real-SQLite grants for handler-routing tests. No disk or live state. */
import Database from 'better-sqlite3';
import { ARCHIVE_RETENTION_SCHEMA } from '../../src/storage/schema-v24.js';
export function accessFixture(accountIds: number[] = [1], emailIds: number[] = [1]): Database.Database {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE accounts (id INTEGER PRIMARY KEY, is_active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE emails (id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL);
    CREATE TABLE access_grants (id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, label TEXT NOT NULL,
      capabilities TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER);
    CREATE TABLE access_grant_accounts (grant_id TEXT NOT NULL, account_id INTEGER NOT NULL, PRIMARY KEY(grant_id, account_id));`);
  db.exec(ARCHIVE_RETENTION_SCHEMA);
  for (const id of accountIds) db.prepare('INSERT INTO accounts(id) VALUES (?)').run(id);
  for (const id of emailIds) db.prepare('INSERT INTO emails(id, account_id) VALUES (?, ?)').run(id, accountIds[0]);
  return db;
}
