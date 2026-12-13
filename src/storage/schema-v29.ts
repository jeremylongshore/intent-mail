/** Content-free, account-bound provider draft review history. */
export const DRAFT_REVIEW_SCHEMA = `
CREATE TABLE draft_review_versions (
  id TEXT PRIMARY KEY CHECK(length(id)=36),
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK(provider IN ('gmail','outlook','imap')),
  provider_draft_id TEXT NOT NULL CHECK(length(provider_draft_id) BETWEEN 1 AND 512),
  version INTEGER NOT NULL CHECK(version > 0),
  digest TEXT NOT NULL CHECK(length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'),
  state TEXT NOT NULL CHECK(state IN ('current','stale','deleted')),
  created_at INTEGER NOT NULL,
  invalidated_at INTEGER,
  UNIQUE(account_id,provider,provider_draft_id,version),
  CHECK((state='current' AND invalidated_at IS NULL) OR (state<>'current' AND invalidated_at IS NOT NULL))
);
CREATE UNIQUE INDEX draft_review_one_current
  ON draft_review_versions(account_id,provider,provider_draft_id) WHERE state='current';
CREATE INDEX draft_review_scope
  ON draft_review_versions(account_id,provider,provider_draft_id,version DESC);
`;
