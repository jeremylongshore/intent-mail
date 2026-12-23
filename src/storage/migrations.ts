import { SEND_OUTBOX_SCHEMA } from './schema-v32.js';
/**
 * Database Migration System
 *
 * Version-based migrations with checksum verification.
 */

import { createHash, randomBytes } from 'crypto';
import { constants, existsSync, fsyncSync, openSync, writeFileSync, closeSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { getDatabase } from './database.js';
import { DATA_DIR } from '../config.js';
import { assertPrivateStatePath, hashPrivateFile, preparePrivateDirectory, usePrivateCreationMask } from './private-state.js';
import { Migration, MigrationRow, StorageError } from '../types/storage.js';
import { ALL_SCHEMA } from './schema.js';
import { ACCOUNT_BACKENDS_AND_FOLDER_STATE } from './schema-v7.js';
import { GROUPING_SCHEMA } from './schema-v21.js';
import { GRAPH_RECOVERY_SCHEMA } from './schema-v22.js';
import { HEALTH_OBSERVATIONS_SCHEMA } from './schema-v23.js';
import { ARCHIVE_RETENTION_SCHEMA } from './schema-v24.js';
import { ARCHIVE_PURGE_SCHEMA } from './schema-v25.js';
import { PROVIDER_ACTION_RECEIPTS_SCHEMA } from './schema-v27.js';
import { ATTACHMENT_TEXT_SCHEMA } from './schema-v26.js';
import { SAVED_SEARCHES_SCHEMA } from './schema-v28.js';
import { DRAFT_REVIEW_SCHEMA } from './schema-v29.js';

/**
 * Calculate SHA-256 checksum of SQL string
 */
function calculateChecksum(sql: string): string {
  return createHash('sha256').update(sql.trim()).digest('hex');
}

/** Save a verified, private SQLite snapshot before any pending schema change. */
function createPreMigrationSnapshot(fromVersion: number, toVersion: number): void {
  const db = getDatabase();
  const directory = preparePrivateDirectory(join(DATA_DIR, 'migration-snapshots'));
  const pageCount = db.pragma('page_count', { simple: true }) as number;
  const pageSize = db.pragma('page_size', { simple: true }) as number;
  const expectedBytes = pageCount * pageSize;
  const filesystem = statfsSync(directory);
  const availableBytes = filesystem.bavail * filesystem.bsize;
  const requiredBytes = Math.max(64 * 1024 * 1024, Math.ceil(expectedBytes * 1.25));
  if (availableBytes < requiredBytes) {
    throw new StorageError('Insufficient local disk space for a pre-migration snapshot; no schema migration was applied', 'MIGRATION_BACKUP_SPACE');
  }

  usePrivateCreationMask();
  const suffix = `${Date.now()}-${randomBytes(8).toString('hex')}`;
  const snapshotPath = assertPrivateStatePath(join(directory, `before-v${fromVersion}-to-v${toVersion}-${suffix}.db`));
  const manifestPath = `${snapshotPath}.json`;
  if (existsSync(snapshotPath) || existsSync(manifestPath)) throw new StorageError('Migration snapshot path already exists', 'MIGRATION_BACKUP_COLLISION');
  try {
    // VACUUM INTO produces a transactionally consistent logical snapshot, including WAL content.
    db.exec(`VACUUM INTO '${snapshotPath.replaceAll("'", "''")}'`);
    assertPrivateStatePath(snapshotPath);
    const snapshot = new Database(snapshotPath, { readonly: true, fileMustExist: true });
    let integrity: string;
    try { integrity = (snapshot.pragma('integrity_check', { simple: true }) as string); }
    finally { snapshot.close(); }
    if (integrity !== 'ok') throw new StorageError('Pre-migration snapshot failed SQLite integrity verification', 'MIGRATION_BACKUP_INVALID');

    const manifest = JSON.stringify({ version: 1, createdAt: new Date().toISOString(), fromVersion, toVersion,
      databaseSnapshot: snapshotPath, databaseSha256: hashPrivateFile(snapshotPath).sha256, integrity, scope: 'SQLite database only; migrations do not modify original blob objects' }, null, 2) + '\n';
    const fd = openSync(manifestPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, manifest, 'utf8'); fsyncSync(fd); } finally { closeSync(fd); }
    assertPrivateStatePath(manifestPath);
  } catch (error) {
    // Keep any completed snapshot if manifest verification failed for manual recovery.
    throw error instanceof StorageError ? error : new StorageError('Could not create a verified pre-migration snapshot; no schema migration was applied', 'MIGRATION_BACKUP_FAILED', error);
  }
}

/**
 * Migration definitions
 */
const migrations: Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    up: ALL_SCHEMA.join('\n\n'),
    checksum: '', // Will be calculated
  },
  {
    version: 2,
    name: 'add_attachment_liberation',
    up: `
-- Add content_hash for deduplication
ALTER TABLE attachments ADD COLUMN content_hash TEXT;

-- Add local_path_hash for content-addressed storage (path based on hash)
-- local_path already exists, we'll use it for the actual file path

-- Add extracted_at timestamp
ALTER TABLE attachments ADD COLUMN extracted_at TEXT;

-- Add index for content_hash for fast duplicate detection
CREATE INDEX IF NOT EXISTS idx_attachments_content_hash ON attachments(content_hash);
`,
    checksum: '', // Will be calculated
  },
  {
    version: 3,
    name: 'add_safe_deletion',
    up: `
-- Add deletion staging columns to emails table
ALTER TABLE emails ADD COLUMN deletion_staged_at TEXT;
ALTER TABLE emails ADD COLUMN deletion_backup_path TEXT;

-- Create deletion log table for audit trail
CREATE TABLE IF NOT EXISTS deletion_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  provider_message_id TEXT NOT NULL,

  -- Email snapshot for recovery
  email_subject TEXT NOT NULL,
  email_from TEXT NOT NULL,
  email_date TEXT NOT NULL,

  -- Deletion workflow
  staged_at TEXT NOT NULL,
  backup_path TEXT,
  committed_at TEXT,
  committed_by TEXT,

  -- Retention info
  retention_days INTEGER NOT NULL DEFAULT 30,
  expires_at TEXT NOT NULL,

  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Indexes for deletion workflow
CREATE INDEX IF NOT EXISTS idx_emails_deletion_staged ON emails(deletion_staged_at);
CREATE INDEX IF NOT EXISTS idx_deletion_log_email_id ON deletion_log(email_id);
CREATE INDEX IF NOT EXISTS idx_deletion_log_account_id ON deletion_log(account_id);
CREATE INDEX IF NOT EXISTS idx_deletion_log_expires_at ON deletion_log(expires_at);
CREATE INDEX IF NOT EXISTS idx_deletion_log_committed_at ON deletion_log(committed_at);
`,
    checksum: '', // Will be calculated
  },
  {
    version: 4,
    name: 'add_realtime_sync',
    up: `
-- Add push notification / watch state columns to accounts
ALTER TABLE accounts ADD COLUMN watch_expiration TEXT;
ALTER TABLE accounts ADD COLUMN watch_history_id TEXT;
ALTER TABLE accounts ADD COLUMN push_enabled INTEGER DEFAULT 0;

-- Create push notification log for debugging and metrics
CREATE TABLE IF NOT EXISTS push_notification_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,

  -- Notification data
  history_id TEXT NOT NULL,
  message_data TEXT,  -- Raw Pub/Sub message (base64 decoded)

  -- Processing state
  received_at TEXT NOT NULL DEFAULT (datetime('now')),
  processed_at TEXT,
  sync_triggered INTEGER DEFAULT 0,

  -- Error tracking
  error TEXT,

  FOREIGN KEY (account_id) REFERENCES accounts(id)
);

-- Index for efficient lookups
CREATE INDEX IF NOT EXISTS idx_push_log_account ON push_notification_log(account_id);
CREATE INDEX IF NOT EXISTS idx_push_log_received ON push_notification_log(received_at);
CREATE INDEX IF NOT EXISTS idx_accounts_watch ON accounts(watch_expiration);
`,
    checksum: '', // Will be calculated
  },
  {
    version: 5,
    name: 'encrypt_oauth_tokens',
    up: `
-- Track per-row token encryption version: 0 = plaintext (legacy),
-- 1 = AES-256-GCM via src/storage/token-crypto.ts. Existing rows default to
-- 0 and are lazily re-encrypted (set to 1) on next token read/write.
ALTER TABLE accounts ADD COLUMN token_enc_version INTEGER NOT NULL DEFAULT 0;
`,
    checksum: '', // Will be calculated
  },
  {
    version: 6,
    name: 'add_digest_cache',
    up: `
-- Per-email cache of the AI-derived digest entry (triage + summary), keyed by
-- (email_id, updated_at) so re-opening the daily digest is instant: only
-- emails whose updated_at changed since last digest are recomputed.
CREATE TABLE IF NOT EXISTS digest_cache (
  email_id INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  payload TEXT NOT NULL,   -- JSON of the cached per-email digest entry
  cached_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (email_id, updated_at)
);

CREATE INDEX IF NOT EXISTS idx_digest_cache_email ON digest_cache(email_id);
`,
    checksum: '', // Will be calculated
  },
  {
    version: 7,
    name: 'account_backends_and_folder_state',
    up: ACCOUNT_BACKENDS_AND_FOLDER_STATE,
    checksum: '',
    rebuildAccounts: true,
  },
  {
    version: 8,
    name: 'imap_secret_reference_profiles',
    up: `CREATE TABLE imap_profiles (
      account_id INTEGER PRIMARY KEY REFERENCES accounts(id),
      connection_json TEXT NOT NULL CHECK(json_valid(connection_json)),
      options_json TEXT NOT NULL CHECK(json_valid(options_json)),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );`,
    checksum: '',
  },
  {
    version: 9,
    name: 'revocable_account_access_grants',
    up: `CREATE TABLE access_grants (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL,
      capabilities TEXT NOT NULL CHECK(json_valid(capabilities)),
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL CHECK(expires_at > created_at),
      revoked_at INTEGER
    );
    CREATE TABLE access_grant_accounts (
      grant_id TEXT NOT NULL REFERENCES access_grants(id) ON DELETE CASCADE,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      PRIMARY KEY(grant_id, account_id)
    );`,
    checksum: '',
  },
  {
    version: 10,
    name: 'stable_archive_search_snapshots',
    up: `DROP TRIGGER emails_fts_update;
    DROP TRIGGER emails_fts_delete;
    CREATE TRIGGER emails_fts_update AFTER UPDATE ON emails BEGIN
      INSERT INTO emails_fts(emails_fts,rowid,subject,body_text,from_name,from_address)
      VALUES('delete',old.id,old.subject,old.body_text,old.from_name,old.from_address);
      INSERT INTO emails_fts(rowid,subject,body_text,from_name,from_address)
      VALUES(new.id,new.subject,new.body_text,new.from_name,new.from_address);
    END;
    CREATE TRIGGER emails_fts_delete AFTER DELETE ON emails BEGIN
      INSERT INTO emails_fts(emails_fts,rowid,subject,body_text,from_name,from_address)
      VALUES('delete',old.id,old.subject,old.body_text,old.from_name,old.from_address);
    END;
    INSERT INTO emails_fts(emails_fts) VALUES('rebuild');
    CREATE TABLE archive_identity (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      archive_id TEXT NOT NULL UNIQUE
    );
    INSERT INTO archive_identity VALUES(1, lower(hex(randomblob(16))));
    CREATE TABLE search_snapshots (
      id TEXT PRIMARY KEY,
      grant_id TEXT NOT NULL REFERENCES access_grants(id) ON DELETE CASCADE,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      secret TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      page_size INTEGER NOT NULL,
      total INTEGER NOT NULL DEFAULT 0,
      bytes INTEGER NOT NULL DEFAULT 0,
      freshness TEXT NOT NULL CHECK(json_valid(freshness))
    );
    CREATE INDEX idx_search_snapshots_expiry ON search_snapshots(expires_at);
    CREATE TABLE search_snapshot_items (
      snapshot_id TEXT NOT NULL REFERENCES search_snapshots(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      email_id INTEGER NOT NULL,
      payload TEXT CHECK(payload IS NULL OR json_valid(payload)),
      PRIMARY KEY(snapshot_id,position)
    );
    CREATE INDEX idx_search_snapshot_email ON search_snapshot_items(email_id);
    CREATE TRIGGER redact_deleted_search_item AFTER DELETE ON emails BEGIN
      UPDATE search_snapshot_items SET payload=NULL WHERE email_id=old.id;
    END;
    CREATE TRIGGER redact_transferred_search_item AFTER UPDATE OF account_id ON emails WHEN new.account_id<>old.account_id BEGIN
      UPDATE search_snapshot_items SET payload=NULL WHERE email_id=old.id;
    END;`,
    checksum: '',
  },
];

migrations.push({ version: 11, name: 'archive_credential_key_binding', checksum: '', up: `
  CREATE TABLE credential_key_state (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    key_check TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
` });

migrations.push({ version: 12, name: 'account_content_disclosure_policy', checksum: '', up: `
  CREATE TABLE account_content_policy (
    account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    policy TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
` });

migrations.push({ version: 13, name: 'provider_consent_and_oauth_sessions', checksum: '', up: `
  ALTER TABLE accounts ADD COLUMN token_revision INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE account_consent (
    account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    profile TEXT NOT NULL, scopes TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('active','reauthorize','revoked')),
    revision INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE oauth_sessions (
    id TEXT PRIMARY KEY, state_hash TEXT NOT NULL UNIQUE, principal TEXT NOT NULL,
    provider TEXT NOT NULL, profile TEXT NOT NULL, redirect_uri TEXT NOT NULL,
    verifier TEXT, account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
    display_name TEXT, status TEXT NOT NULL, expires_at INTEGER NOT NULL,
    result_account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE
  );
  CREATE TABLE oauth_refresh_leases (
    account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    owner TEXT NOT NULL, expires_at INTEGER NOT NULL
  );
` });

migrations.push({ version: 14, name: 'durable_graph_discovery_and_identity', checksum: '', up: `
  CREATE TABLE graph_sync_jobs (
    account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK(revision > 0),
    state_json TEXT NOT NULL CHECK(json_valid(state_json))
  );
  CREATE TABLE graph_folder_inventory (
    account_id INTEGER NOT NULL, folder_id TEXT NOT NULL,
    generation TEXT NOT NULL, present INTEGER NOT NULL CHECK(present IN (0,1)),
    PRIMARY KEY(account_id, folder_id),
    FOREIGN KEY(account_id, folder_id) REFERENCES mail_folders(account_id, folder_id) ON DELETE CASCADE
  );
  CREATE TABLE graph_id_aliases (
    account_id INTEGER NOT NULL, resource_type TEXT NOT NULL CHECK(resource_type IN ('message','attachment')),
    source_id TEXT NOT NULL, immutable_id TEXT NOT NULL, email_id INTEGER NOT NULL,
    PRIMARY KEY(account_id, resource_type, source_id),
    FOREIGN KEY(account_id, email_id) REFERENCES emails(account_id, id) ON DELETE CASCADE
  );
` });

migrations.push({ version: 15, name: 'imap_folder_cycles_and_coverage', checksum: '', up: `
  ALTER TABLE message_sources ADD COLUMN provider_flags TEXT CHECK(provider_flags IS NULL OR json_valid(provider_flags));
  CREATE TABLE imap_sync_jobs (
    account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK(revision > 0), state_json TEXT NOT NULL CHECK(json_valid(state_json))
  );
  CREATE TABLE imap_folder_inventory (
    account_id INTEGER NOT NULL, folder_id TEXT NOT NULL, generation TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','partial','complete','excluded','missing','failed')),
    reason TEXT, completed_at TEXT,
    PRIMARY KEY(account_id,folder_id),
    FOREIGN KEY(account_id,folder_id) REFERENCES mail_folders(account_id,folder_id) ON DELETE CASCADE
  );
` });

migrations.push({ version: 16, name: 'durable_sync_account_leases', checksum: '', up: `
  CREATE TABLE sync_schedule (
    account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    epoch INTEGER NOT NULL DEFAULT 0 CHECK(epoch >= 0),
    owner TEXT, expires_at INTEGER NOT NULL DEFAULT 0 CHECK(expires_at >= 0),
    next_attempt_at INTEGER NOT NULL DEFAULT 0 CHECK(next_attempt_at >= 0),
    last_started_at INTEGER NOT NULL DEFAULT 0 CHECK(last_started_at >= 0)
  );
  CREATE INDEX sync_schedule_active ON sync_schedule(expires_at) WHERE owner IS NOT NULL;
` });

migrations.push({ version: 17, name: 'fair_sync_admission_queue', checksum: '', up: `
  CREATE TABLE sync_waiters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE,
    owner TEXT NOT NULL UNIQUE,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX sync_waiters_expiry ON sync_waiters(expires_at);
  CREATE TABLE sync_idle_leases (
    account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    owner TEXT NOT NULL, expires_at INTEGER NOT NULL
  );
` });

migrations.push({ version: 18, name: 'failed_sync_items', checksum: '', up: `
  CREATE TABLE sync_quarantine (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    folder_id TEXT NOT NULL,
    epoch TEXT NOT NULL,
    remote_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 1 CHECK(attempts > 0),
    status TEXT NOT NULL CHECK(status IN ('blocked','retry','resolved')),
    first_failed_at INTEGER NOT NULL,
    last_failed_at INTEGER NOT NULL,
    resolved_at INTEGER,
    resolution TEXT CHECK(resolution IN ('stored','absent','superseded')),
    UNIQUE(account_id,folder_id,epoch,remote_id),
    FOREIGN KEY(account_id,folder_id) REFERENCES mail_folders(account_id,folder_id) ON DELETE CASCADE
  );
  CREATE INDEX sync_quarantine_status ON sync_quarantine(account_id,status,id);
` });

migrations.push({ version: 19, name: 'durable_sync_failure_policy', checksum: '', up: `
  ALTER TABLE accounts ADD COLUMN sync_configuration_revision INTEGER NOT NULL DEFAULT 0;
  CREATE TRIGGER sync_imap_configuration_revision AFTER UPDATE ON imap_profiles BEGIN
    UPDATE accounts SET sync_configuration_revision=sync_configuration_revision+1 WHERE id=NEW.account_id;
  END;
  ALTER TABLE sync_schedule ADD COLUMN failure_count INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sync_schedule ADD COLUMN failure_code TEXT;
  ALTER TABLE sync_schedule ADD COLUMN provider_retry_after_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sync_schedule ADD COLUMN blocked_revision TEXT;
  ALTER TABLE sync_schedule ADD COLUMN resume_requested INTEGER NOT NULL DEFAULT 0 CHECK(resume_requested IN (0,1));
  UPDATE sync_schedule SET provider_retry_after_at=next_attempt_at;
` });

migrations.push({ version: 20, name: 'preserved_source_artifacts', checksum: '', up: `
  CREATE TABLE archive_sources (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    folder_id TEXT NOT NULL, epoch TEXT NOT NULL, remote_id TEXT NOT NULL,
    sha256 TEXT NOT NULL CHECK(length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
    size_bytes INTEGER NOT NULL CHECK(size_bytes>=0 AND size_bytes<=67108864),
    provenance TEXT NOT NULL CHECK(provenance IN ('provider-original','reconstructed')),
    parse_status TEXT NOT NULL DEFAULT 'pending' CHECK(parse_status IN ('pending','parsed','failed')),
    diagnostic TEXT CHECK(diagnostic IN ('MIME_PARSE_FAILED','INVALID_MESSAGE_METADATA','ATTACHMENT_CAPTURE_FAILED')),
    email_id INTEGER,
    captured_at INTEGER NOT NULL,
    UNIQUE(account_id,folder_id,epoch,remote_id,sha256),
    FOREIGN KEY(account_id,email_id) REFERENCES emails(account_id,id) ON DELETE CASCADE
  );
  CREATE INDEX archive_sources_email ON archive_sources(account_id,email_id);
  CREATE TABLE archive_parts (
    source_id INTEGER NOT NULL REFERENCES archive_sources(id) ON DELETE CASCADE,
    part_id TEXT NOT NULL,
    sha256 TEXT CHECK(length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
    size_bytes INTEGER CHECK(size_bytes>=0 AND size_bytes<=67108864),
    unavailable_reason TEXT CHECK(unavailable_reason IN ('REFERENCE_ATTACHMENT','PROVIDER_UNAVAILABLE','TOO_LARGE')),
    CHECK((sha256 IS NOT NULL AND size_bytes IS NOT NULL AND unavailable_reason IS NULL)
      OR (sha256 IS NULL AND size_bytes IS NULL AND unavailable_reason IS NOT NULL)),
    PRIMARY KEY(source_id,part_id)
  );
` });

migrations.push({ version: 21, name: 'reversible_message_groups', checksum: '', up: GROUPING_SCHEMA });
migrations.push({ version: 22, name: 'graph_historical_copies', checksum: '', up: GRAPH_RECOVERY_SCHEMA });
migrations.push({ version: 23, name: 'content_free_health_observations', checksum: '', up: HEALTH_OBSERVATIONS_SCHEMA });
migrations.push({ version: 24, name: 'independent_archive_retention', checksum: '', up: ARCHIVE_RETENTION_SCHEMA });
migrations.push({ version: 25, name: 'recoverable_local_archive_purge', checksum: '', up: ARCHIVE_PURGE_SCHEMA });
migrations.push({ version: 26, name: 'bounded_attachment_text_index', checksum: '', up: ATTACHMENT_TEXT_SCHEMA });
migrations.push({ version: 27, name: 'content_free_provider_action_receipts', checksum: '', up: PROVIDER_ACTION_RECEIPTS_SCHEMA });
migrations.push({ version: 28, name: 'grant_scoped_saved_archive_searches', checksum: '', up: SAVED_SEARCHES_SCHEMA });
migrations.push({ version: 29, name: 'content_free_draft_review_versions', checksum: '', up: DRAFT_REVIEW_SCHEMA });

migrations.push({ version: 30, name: 'provider_draft_review_revisions', checksum: '', up: `
ALTER TABLE draft_review_versions ADD COLUMN provider_revision TEXT;
UPDATE draft_review_versions SET state='stale', invalidated_at=created_at WHERE state='current';
` });

migrations.push({ version: 31, name: 'draft_mutation_generations', checksum: '', up: `
CREATE TABLE draft_mutation_generations (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  provider_draft_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  PRIMARY KEY (account_id, provider, provider_draft_id)
);
` });

migrations.push({version:32,name:'reviewed_send_outbox',checksum:'',up:SEND_OUTBOX_SCHEMA});

migrations.push({version:33,name:'bind_provider_reviews_to_submissions',checksum:'',up:`
ALTER TABLE draft_review_versions ADD COLUMN submission_digest TEXT;
`});

migrations.push({ version: 34, name: 'completed_local_rule_batches', checksum: '', up: `
ALTER TABLE rules ADD COLUMN review_revision INTEGER NOT NULL DEFAULT 1;
CREATE TRIGGER rules_revision_after_edit
AFTER UPDATE OF account_id, name, description, trigger, conditions, actions, is_active ON rules
BEGIN
  UPDATE rules SET review_revision = OLD.review_revision + 1 WHERE id = NEW.id;
END;
CREATE TABLE completed_rule_batches (
  preview_id TEXT PRIMARY KEY CHECK(length(preview_id)=64),
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  completed_at INTEGER NOT NULL
);
` });

migrations.push({ version: 35, name: 'local_message_embeddings', checksum: '', up: `
CREATE TABLE message_embeddings (
  email_id INTEGER PRIMARY KEY REFERENCES emails(id) ON DELETE CASCADE,
  model_digest TEXT NOT NULL,
  vector BLOB NOT NULL CHECK(length(vector)=1536)
);
CREATE TRIGGER invalidate_message_embedding AFTER UPDATE OF subject,body_text,account_id ON emails
WHEN old.subject IS NOT new.subject OR old.body_text IS NOT new.body_text OR old.account_id IS NOT new.account_id
BEGIN DELETE FROM message_embeddings WHERE email_id=new.id; END;
` });

// Provider cutovers keep the historical and current collection streams independent.
migrations.push({ version: 36, name: 'backend_scoped_mailbox_addresses', checksum: '', rebuildAccounts: true, up: `
CREATE TABLE accounts_v36 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL CHECK(provider IN ('gmail', 'outlook', 'imap')),
  backend TEXT NOT NULL CHECK(backend IN ('gmail-api', 'microsoft-graph', 'imap')),
  email TEXT NOT NULL,
  display_name TEXT,
  access_token TEXT,
  refresh_token TEXT,
  token_expires_at TEXT,
  last_history_id TEXT,
  delta_token TEXT,
  last_sync_at TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  watch_expiration TEXT,
  watch_history_id TEXT,
  push_enabled INTEGER DEFAULT 0,
  token_enc_version INTEGER NOT NULL DEFAULT 0,
  token_revision INTEGER NOT NULL DEFAULT 0,
  sync_configuration_revision INTEGER NOT NULL DEFAULT 0,
  UNIQUE(backend, email),
  CHECK(backend = 'imap' OR (provider = 'gmail' AND backend = 'gmail-api')
    OR (provider = 'outlook' AND backend = 'microsoft-graph'))
);
INSERT INTO accounts_v36 (
  id, provider, backend, email, display_name, access_token, refresh_token, token_expires_at,
  last_history_id, delta_token, last_sync_at, is_active, created_at, updated_at,
  watch_expiration, watch_history_id, push_enabled, token_enc_version, token_revision, sync_configuration_revision
) SELECT id, provider, backend, email, display_name, access_token, refresh_token, token_expires_at,
  last_history_id, delta_token, last_sync_at, is_active, created_at, updated_at,
  watch_expiration, watch_history_id, push_enabled, token_enc_version, token_revision, sync_configuration_revision
  FROM accounts;
DROP TABLE accounts;
ALTER TABLE accounts_v36 RENAME TO accounts;
` });

// Calculate checksums for all migrations
migrations.forEach((migration) => {
  migration.checksum = calculateChecksum(migration.up);
});

/** Refuse offline restore writes unless this binary recognizes the entire archive schema. */
export function assertRestoreSchema(db: Database.Database, expectedVersion = migrations.length): void {
  const rows = db.prepare('SELECT version, checksum FROM migrations ORDER BY version').all() as MigrationRow[];
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1 || expectedVersion > migrations.length ||
      rows.length !== expectedVersion || !rows.every((row, index) =>
    row.version === migrations[index]?.version && row.checksum === migrations[index]?.checksum)) {
    throw new StorageError('Use a matching application version for this snapshot', 'RESTORE_SCHEMA_MISMATCH');
  }
}

/**
 * Get applied migrations from database
 */
function getAppliedMigrations(): MigrationRow[] {
  const db = getDatabase();

  // Ensure migrations table exists
  db.exec(`
    CREATE TABLE IF NOT EXISTS migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      version INTEGER NOT NULL UNIQUE,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now')),
      checksum TEXT NOT NULL
    );
  `);

  const stmt = db.prepare('SELECT * FROM migrations ORDER BY version ASC');
  return stmt.all() as MigrationRow[];
}

/**
 * Apply a single migration
 */
function applyMigration(migration: Migration): void {
  const db = getDatabase();

  console.error(`Applying migration v${migration.version}: ${migration.name}`);

  if (migration.rebuildAccounts && db.inTransaction) {
    throw new StorageError('Account rebuild cannot run inside another transaction', 'MIGRATION_NESTED_TRANSACTION');
  }
  const foreignKeys = db.pragma('foreign_keys', { simple: true }) as number;
  // SQLite's documented table-rebuild procedure disables FK enforcement before BEGIN,
  // preserves schema objects, checks references inside the transaction, and restores FK mode.
  // https://sqlite.org/lang_altertable.html#making_other_kinds_of_table_schema_changes
  if (migration.rebuildAccounts) db.pragma('foreign_keys = OFF');

  // Run migration in transaction
  const transaction = db.transaction(() => {
    const objects = migration.rebuildAccounts
      ? db.prepare(`SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL
          AND (type IN ('view', 'trigger') OR (type = 'index' AND tbl_name = 'accounts'))`)
        .all() as Array<{ type: string; name: string; sql: string }>
      : [];
    const sequence = migration.rebuildAccounts
      ? (db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'accounts'").get() as { seq: number } | undefined)?.seq
      : undefined;
    // Preserve views and triggers while the referenced accounts table is temporarily absent.
    for (const object of objects) {
      if (object.type !== 'index') db.exec(`DROP ${object.type.toUpperCase()} "${object.name.replaceAll('"', '""')}"`);
    }
    // Execute migration SQL
    db.exec(migration.up);
    for (const object of objects) db.exec(object.sql);
    if (sequence !== undefined) {
      const updated = db.prepare("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'accounts'").run(sequence);
      if (!updated.changes) db.prepare("INSERT INTO sqlite_sequence(name, seq) VALUES ('accounts', ?)").run(sequence);
    }
    if (migration.rebuildAccounts && (db.pragma('foreign_key_check') as unknown[]).length) {
      throw new StorageError('Account migration would leave broken references', 'MIGRATION_FOREIGN_KEY_ERROR');
    }

    // Record migration
    db.prepare(`
      INSERT INTO migrations (version, name, checksum)
      VALUES (?, ?, ?)
    `).run(migration.version, migration.name, migration.checksum);
  });

  try { transaction.immediate(); }
  finally {
    if (migration.rebuildAccounts) db.pragma(`foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}`);
  }

  console.error(`✓ Migration v${migration.version} applied successfully`);
}

/**
 * Run all pending migrations
 */
export function runMigrations(): void {
  console.error('Checking for pending migrations...');
  if (getDatabase().inTransaction) {
    throw new StorageError('Migrations cannot run inside another transaction', 'MIGRATION_NESTED_TRANSACTION');
  }

  const appliedMigrations = getAppliedMigrations();
  const latestSupportedVersion = migrations.at(-1)?.version ?? 0;
  const appliedVersionsSorted = appliedMigrations.map(migration => migration.version).sort((a, b) => a - b);
  const unknownVersion = appliedVersionsSorted.find(version => version > latestSupportedVersion);
  if (unknownVersion !== undefined) {
    throw new StorageError(
      `Archive schema v${unknownVersion} is newer than this application supports (v${latestSupportedVersion}); upgrade the application before opening this archive`,
      'MIGRATION_NEWER_SCHEMA'
    );
  }
  for (let index = 0; index < appliedVersionsSorted.length; index++) {
    const expected = index + 1;
    if (appliedVersionsSorted[index] !== expected) {
      throw new StorageError(
        `Archive migration history is incomplete: expected v${expected}, found v${appliedVersionsSorted[index]}; restore a verified archive snapshot`,
        'MIGRATION_HISTORY_GAP'
      );
    }
  }
  const pendingMigrations = migrations.filter(migration => !appliedMigrations.some(applied => applied.version === migration.version));
  if (pendingMigrations.length > 0) {
    const currentVersion = appliedVersionsSorted.at(-1) ?? 0;
    createPreMigrationSnapshot(currentVersion, pendingMigrations.at(-1)!.version);
  }
  const appliedVersions = new Map(
    appliedMigrations.map((m) => [m.version, m])
  );

  let migrationsApplied = 0;

  for (const migration of migrations) {
    const applied = appliedVersions.get(migration.version);

    if (applied) {
      // Migration already applied - verify checksum
      if (applied.checksum !== migration.checksum) {
        throw new StorageError(
          `Migration v${migration.version} checksum mismatch! ` +
            `Database has been tampered with or migration changed after application.\n` +
            `Expected: ${migration.checksum}\n` +
            `Got: ${applied.checksum}`,
          'MIGRATION_CHECKSUM_MISMATCH'
        );
      }
      console.error(`✓ Migration v${migration.version} already applied (checksum verified)`);
      continue;
    }

    // Apply pending migration
    applyMigration(migration);
    migrationsApplied++;
  }

  if (migrationsApplied === 0) {
    console.error('All migrations up to date');
  } else {
    console.error(`Applied ${migrationsApplied} migration(s)`);
  }
}

/**
 * Get current schema version
 */
export function getCurrentVersion(): number {
  const appliedMigrations = getAppliedMigrations();

  if (appliedMigrations.length === 0) {
    return 0;
  }

  return Math.max(...appliedMigrations.map((m) => m.version));
}

/**
 * Get migration history
 */
export function getMigrationHistory(): MigrationRow[] {
  return getAppliedMigrations();
}
