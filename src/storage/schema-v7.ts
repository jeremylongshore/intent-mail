/** Additive migration from the frozen v0.5.1 schema. Do not edit migrations 1–6. */
export const ACCOUNT_BACKENDS_AND_FOLDER_STATE = `
CREATE TABLE accounts_v7 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL CHECK(provider IN ('gmail', 'outlook', 'imap')),
  backend TEXT NOT NULL CHECK(backend IN ('gmail-api', 'microsoft-graph', 'imap')),
  email TEXT NOT NULL UNIQUE,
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
  CHECK(backend = 'imap' OR (provider = 'gmail' AND backend = 'gmail-api')
    OR (provider = 'outlook' AND backend = 'microsoft-graph'))
);
INSERT INTO accounts_v7 (
  id, provider, backend, email, display_name, access_token, refresh_token, token_expires_at,
  last_history_id, delta_token, last_sync_at, is_active, created_at, updated_at,
  watch_expiration, watch_history_id, push_enabled, token_enc_version
)
SELECT id, provider, CASE provider WHEN 'gmail' THEN 'gmail-api' ELSE 'microsoft-graph' END,
  email, display_name, access_token, refresh_token, token_expires_at,
  last_history_id, delta_token, last_sync_at, is_active, created_at, updated_at,
  watch_expiration, watch_history_id, push_enabled, token_enc_version FROM accounts;
DROP TABLE accounts;
ALTER TABLE accounts_v7 RENAME TO accounts;
CREATE INDEX idx_accounts_backend ON accounts(backend);

CREATE TABLE mail_folders (
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  folder_id TEXT NOT NULL CHECK(length(folder_id) > 0),
  display_name TEXT NOT NULL,
  role TEXT,
  selected INTEGER NOT NULL DEFAULT 1 CHECK(selected IN (0, 1)),
  PRIMARY KEY(account_id, folder_id)
);
CREATE TABLE sync_cursors (
  account_id INTEGER NOT NULL,
  folder_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('imap', 'gmail', 'graph')),
  cursor_json TEXT NOT NULL CHECK(json_valid(cursor_json)),
  revision INTEGER NOT NULL CHECK(revision > 0),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY(account_id, folder_id),
  FOREIGN KEY(account_id, folder_id) REFERENCES mail_folders(account_id, folder_id)
);
CREATE UNIQUE INDEX idx_emails_account_id_id ON emails(account_id, id);
CREATE TABLE message_sources (
  account_id INTEGER NOT NULL,
  folder_id TEXT NOT NULL,
  epoch TEXT NOT NULL DEFAULT '',
  remote_id TEXT NOT NULL CHECK(length(remote_id) > 0),
  email_id INTEGER NOT NULL,
  present INTEGER NOT NULL DEFAULT 1 CHECK(present IN (0, 1)),
  PRIMARY KEY(account_id, folder_id, epoch, remote_id),
  FOREIGN KEY(account_id, folder_id) REFERENCES mail_folders(account_id, folder_id),
  FOREIGN KEY(account_id, email_id) REFERENCES emails(account_id, id)
);
CREATE INDEX idx_message_sources_email ON message_sources(email_id);
`;
