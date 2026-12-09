/**
 * Database Connection Singleton
 *
 * Manages SQLite connection lifecycle with WAL mode and foreign keys enabled.
 */

import Database from 'better-sqlite3';
import { dirname } from 'node:path';
import { DB_PATH } from '../config.js';
import { StorageError } from '../types/storage.js';
import { prepareArchiveState, assertPrivateStatePath, usePrivateCreationMask } from './private-state.js';

let db: Database.Database | null = null;

/** Existing archive only. Never create directories, migrate, checkpoint or repair. */
export function initReadonlyDatabase(): void {
  if (db) {
    if (!db.readonly) throw new StorageError('Writable connection already initialized', 'DB_INIT_ERROR');
    return;
  }
  let opened: Database.Database | undefined;
  try {
    assertPrivateStatePath(dirname(DB_PATH), true);
    for (const suffix of ['', '-wal', '-shm', '-journal']) assertPrivateStatePath(DB_PATH + suffix);
    usePrivateCreationMask();
    opened = new Database(DB_PATH, { readonly: true, fileMustExist: true });
    opened.pragma('query_only = ON');
    opened.pragma('temp_store = MEMORY');
    for (const suffix of ['', '-wal', '-shm', '-journal']) assertPrivateStatePath(DB_PATH + suffix);
    db = opened;
  } catch {
    opened?.close();
    throw new StorageError('Existing private archive unavailable', 'DB_INIT_ERROR');
  }
}

/**
 * Initialize database connection
 * - Creates data directory if needed
 * - Enables foreign keys
 * - Enables WAL mode for concurrency
 */
export async function initDatabase(): Promise<void> {
  if (db) {
    return; // Already initialized
  }

  let opened: Database.Database | undefined;
  try {
    const databasePath = prepareArchiveState(DB_PATH);
    opened = new Database(databasePath);

    // Enable foreign key constraints
    opened.pragma('foreign_keys = ON');

    // Enable WAL mode for better concurrency (readers don't block writers)
    opened.pragma('journal_mode = WAL');
    // Purge must durably commit reference removal before unlinking archive bytes.
    opened.pragma('synchronous = FULL');
    // Keep sorting/index intermediates out of public temporary directories.
    opened.pragma('temp_store = MEMORY');
    for (const suffix of ['', '-wal', '-shm', '-journal']) assertPrivateStatePath(databasePath + suffix);
    db = opened;

    console.error(`Database initialized at ${databasePath}`);
  } catch (error) {
    opened?.close();
    db = null;
    throw new StorageError(
      `Failed to initialize database: ${error instanceof Error ? error.message : String(error)}`,
      'DB_INIT_ERROR',
      error
    );
  }
}

/**
 * Get database connection
 * @throws {StorageError} If database is not initialized
 */
export function getDatabase(): Database.Database {
  if (!db) {
    throw new StorageError(
      'Database not initialized. Call initDatabase() first.',
      'DB_NOT_INITIALIZED'
    );
  }
  return db;
}

/**
 * Close database connection gracefully
 */
export function closeDatabase(): void {
  if (db) {
    db.close();
    db = null;
    console.error('Database connection closed');
  }
}

/**
 * Check if database is open
 */
export function isDatabaseOpen(): boolean {
  return db !== null && db.open;
}
