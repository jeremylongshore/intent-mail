export const SAVED_SEARCHES_SCHEMA = `
CREATE TABLE saved_archive_searches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  grant_id TEXT NOT NULL REFERENCES access_grants(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 64),
  query TEXT NOT NULL CHECK(length(query) BETWEEN 1 AND 500),
  created_at INTEGER NOT NULL,
  UNIQUE(grant_id, account_id, name)
);
CREATE INDEX idx_saved_archive_searches_scope ON saved_archive_searches(grant_id, account_id, name);
`;
