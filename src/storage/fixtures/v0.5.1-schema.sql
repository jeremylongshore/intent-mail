-- Frozen v0.5.1 schema/checksums captured from commit 5c699df. Synthetic upgrade fixture; no mail data.

CREATE TABLE IF NOT EXISTS migrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  version INTEGER NOT NULL UNIQUE,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL DEFAULT (datetime('now')),
  checksum TEXT NOT NULL
);



CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL CHECK(provider IN ('gmail', 'outlook')),
  email TEXT NOT NULL UNIQUE,
  display_name TEXT,

  -- OAuth tokens (plaintext for Phase 1, encrypt later)
  access_token TEXT,
  refresh_token TEXT,
  token_expires_at TEXT,

  -- Delta sync state
  last_history_id TEXT,  -- Gmail History API
  delta_token TEXT,       -- Outlook Graph API
  last_sync_at TEXT,

  -- Status
  is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);



CREATE TABLE IF NOT EXISTS emails (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,

  -- Provider-specific ID (Gmail message ID or Outlook Graph ID)
  provider_message_id TEXT NOT NULL,
  thread_id TEXT,

  -- Core email fields
  from_address TEXT NOT NULL,
  from_name TEXT,
  to_addresses TEXT NOT NULL,  -- JSON array
  cc_addresses TEXT,            -- JSON array
  bcc_addresses TEXT,           -- JSON array
  subject TEXT NOT NULL,
  body_text TEXT,
  body_html TEXT,
  snippet TEXT,

  -- Metadata
  date TEXT NOT NULL,
  received_at TEXT,

  -- Flags (comma-separated: SEEN, FLAGGED, etc.)
  flags TEXT DEFAULT '',

  -- Labels/folders (JSON array)
  labels TEXT DEFAULT '[]',

  -- Threading
  in_reply_to TEXT,
  reference_headers TEXT,

  -- Sync metadata
  raw_headers TEXT,  -- JSON object
  size_bytes INTEGER,
  has_attachments INTEGER NOT NULL DEFAULT 0 CHECK(has_attachments IN (0, 1)),

  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),

  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE,
  UNIQUE (account_id, provider_message_id)
);



CREATE TABLE IF NOT EXISTS attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email_id INTEGER NOT NULL,

  -- Attachment metadata
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  content_id TEXT,  -- For inline images

  -- Provider-specific ID
  provider_attachment_id TEXT,

  -- File storage (Phase 1: null, Phase 2: local path)
  local_path TEXT,

  created_at TEXT NOT NULL DEFAULT (datetime('now')),

  FOREIGN KEY (email_id) REFERENCES emails(id) ON DELETE CASCADE
);



CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,

  -- Rule metadata
  name TEXT NOT NULL,
  description TEXT,

  -- Trigger type
  trigger TEXT NOT NULL CHECK(trigger IN ('on_new_email', 'manual', 'scheduled')),

  -- Conditions and actions (stored as JSON)
  conditions TEXT NOT NULL,  -- JSON array of conditions
  actions TEXT NOT NULL,     -- JSON array of actions

  -- Status
  is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0, 1)),

  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),

  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);



CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id INTEGER NOT NULL,
  email_id INTEGER NOT NULL,

  -- Execution details
  execution_result TEXT NOT NULL,  -- JSON: RuleExecutionResult
  state_before TEXT NOT NULL,      -- JSON: email state before actions
  state_after TEXT,                -- JSON: email state after actions (null if dry-run)

  -- Timestamps
  executed_at TEXT NOT NULL DEFAULT (datetime('now')),
  rolled_back INTEGER NOT NULL DEFAULT 0 CHECK(rolled_back IN (0, 1)),
  rolled_back_at TEXT,

  FOREIGN KEY (rule_id) REFERENCES rules(id) ON DELETE CASCADE,
  FOREIGN KEY (email_id) REFERENCES emails(id) ON DELETE CASCADE
);



CREATE VIRTUAL TABLE IF NOT EXISTS emails_fts USING fts5(
  subject,
  body_text,
  from_name,
  from_address,
  content='emails',
  content_rowid='id',
  tokenize='porter unicode61'
);



CREATE TRIGGER IF NOT EXISTS emails_fts_insert AFTER INSERT ON emails BEGIN
  INSERT INTO emails_fts(rowid, subject, body_text, from_name, from_address)
  VALUES (new.id, new.subject, new.body_text, new.from_name, new.from_address);
END;



CREATE TRIGGER IF NOT EXISTS emails_fts_update AFTER UPDATE ON emails BEGIN
  UPDATE emails_fts
  SET subject = new.subject,
      body_text = new.body_text,
      from_name = new.from_name,
      from_address = new.from_address
  WHERE rowid = old.id;
END;



CREATE TRIGGER IF NOT EXISTS emails_fts_delete AFTER DELETE ON emails BEGIN
  DELETE FROM emails_fts WHERE rowid = old.id;
END;


CREATE INDEX IF NOT EXISTS idx_accounts_provider ON accounts(provider);

CREATE INDEX IF NOT EXISTS idx_accounts_email ON accounts(email);

CREATE INDEX IF NOT EXISTS idx_accounts_is_active ON accounts(is_active);

CREATE INDEX IF NOT EXISTS idx_emails_account_date ON emails(account_id, date DESC);

CREATE INDEX IF NOT EXISTS idx_emails_thread_id ON emails(thread_id);

CREATE INDEX IF NOT EXISTS idx_emails_from_address ON emails(from_address);

CREATE INDEX IF NOT EXISTS idx_emails_flags ON emails(flags);

CREATE INDEX IF NOT EXISTS idx_attachments_email_id ON attachments(email_id);

CREATE INDEX IF NOT EXISTS idx_attachments_filename ON attachments(filename);

CREATE INDEX IF NOT EXISTS idx_rules_account_id ON rules(account_id);

CREATE INDEX IF NOT EXISTS idx_rules_is_active ON rules(is_active);

CREATE INDEX IF NOT EXISTS idx_rules_trigger ON rules(trigger);

CREATE INDEX IF NOT EXISTS idx_audit_log_rule_id ON audit_log(rule_id);

CREATE INDEX IF NOT EXISTS idx_audit_log_email_id ON audit_log(email_id);

CREATE INDEX IF NOT EXISTS idx_audit_log_executed_at ON audit_log(executed_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_log_rolled_back ON audit_log(rolled_back);
INSERT INTO migrations (version,name,checksum) VALUES (1,'initial_schema','35a70b4c312b53902f741894a6d9162a9c43f69bde012cf38aeb8c5867229b7a');

-- Add content_hash for deduplication
ALTER TABLE attachments ADD COLUMN content_hash TEXT;

-- Add local_path_hash for content-addressed storage (path based on hash)
-- local_path already exists, we'll use it for the actual file path

-- Add extracted_at timestamp
ALTER TABLE attachments ADD COLUMN extracted_at TEXT;

-- Add index for content_hash for fast duplicate detection
CREATE INDEX IF NOT EXISTS idx_attachments_content_hash ON attachments(content_hash);

INSERT INTO migrations (version,name,checksum) VALUES (2,'add_attachment_liberation','66fa5ca96f76d38714960cf9e183de321e1d331b80249f3f0d9cff003ce5e46e');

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

INSERT INTO migrations (version,name,checksum) VALUES (3,'add_safe_deletion','d432a02815af0b173f031dc49f63122d584b5685760b69a6b099d4a97015d28d');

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

INSERT INTO migrations (version,name,checksum) VALUES (4,'add_realtime_sync','a74e640bddb08455752b30e1740002825972a33a089ad34a7d2989ea7af52bd6');

-- Track per-row token encryption version: 0 = plaintext (legacy),
-- 1 = AES-256-GCM via src/storage/token-crypto.ts. Existing rows default to
-- 0 and are lazily re-encrypted (set to 1) on next token read/write.
ALTER TABLE accounts ADD COLUMN token_enc_version INTEGER NOT NULL DEFAULT 0;

INSERT INTO migrations (version,name,checksum) VALUES (5,'encrypt_oauth_tokens','60e383f95cd80564622715bf5e6c3ee4f8557e9f0ac3041b1e5a271f8786e6e6');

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

INSERT INTO migrations (version,name,checksum) VALUES (6,'add_digest_cache','3ec151422bf5670e642f26a3bf0525b12caebe76987550fe3d6158c640e42d3d');
