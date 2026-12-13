/** Content-free per-message receipts for provider writes and local reconciliation. */
export const PROVIDER_ACTION_RECEIPTS_SCHEMA = `
  CREATE TABLE provider_action_receipts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    email_id INTEGER NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK(provider IN ('gmail','outlook','imap')),
    operation TEXT NOT NULL CHECK(operation IN ('flag','mark_read','move','archive','unsubscribe','rollback','rule_action')),
    state TEXT NOT NULL CHECK(state IN ('started','provider_succeeded','complete','failed','local_sync_failed','compensation_failed')),
    parent_receipt_id INTEGER REFERENCES provider_action_receipts(id),
    before_state TEXT NOT NULL DEFAULT '{}',
    after_state TEXT,
    error_code TEXT CHECK(error_code IS NULL OR (length(error_code) BETWEEN 1 AND 64 AND error_code NOT GLOB '*[^A-Z0-9_]*')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER
  );
  CREATE INDEX provider_action_receipts_email ON provider_action_receipts(account_id,email_id,id DESC);
`;
