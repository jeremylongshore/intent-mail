/** Collection lifetime is separate from local archive lifetime. */
export const ARCHIVE_RETENTION_SCHEMA = `
  CREATE TABLE archive_retention (
    account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE RESTRICT,
    mode TEXT NOT NULL DEFAULT 'retain-until-purge' CHECK(mode='retain-until-purge'),
    disconnected_at INTEGER,
    updated_at INTEGER NOT NULL
  );
`;
