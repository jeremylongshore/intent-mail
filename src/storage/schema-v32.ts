/** A receipt contains delivery metadata only. Message bytes stay with the caller. */
export const SEND_OUTBOX_SCHEMA = `
CREATE TABLE send_outbox (
  id TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  grant_id TEXT NOT NULL,
  draft_key TEXT NOT NULL,
  digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('review','unknown','accepted','sent_copy')),
  expires_at INTEGER NOT NULL,
  attempted_at INTEGER,
  accepted_at INTEGER,
  sent_copy_id TEXT,
  UNIQUE(account_id,draft_key)
);`;
