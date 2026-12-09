/** Durable local erasure, independent of provider state and collection leases. */
export const ARCHIVE_PURGE_SCHEMA = `
  CREATE TABLE archive_purge_jobs (
    id TEXT PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
    creator_grant TEXT NOT NULL, executor_grant TEXT,
    fingerprint TEXT NOT NULL, selection_json TEXT NOT NULL CHECK(json_valid(selection_json)),
    summary_json TEXT NOT NULL CHECK(json_valid(summary_json)),
    state TEXT NOT NULL CHECK(state IN ('preview','purging','complete')),
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, started_at INTEGER, completed_at INTEGER
  );
  CREATE INDEX archive_purge_account ON archive_purge_jobs(account_id,state);
  CREATE TABLE archive_purge_assets (
    job_id TEXT NOT NULL REFERENCES archive_purge_jobs(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('blob','cache')), locator TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','deleted','shared')),
    PRIMARY KEY(job_id,kind,locator)
  );
  CREATE TABLE archive_purge_suppression (
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
    kind TEXT NOT NULL CHECK(kind IN ('message','source')), identity TEXT NOT NULL,
    job_id TEXT NOT NULL REFERENCES archive_purge_jobs(id) ON DELETE RESTRICT,
    PRIMARY KEY(account_id,kind,identity)
  );
  CREATE TABLE archive_content_epochs (
    account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL DEFAULT 0
  );
  ALTER TABLE graph_recovery_events ADD COLUMN redacted_hash TEXT;
  ALTER TABLE graph_recovery_events ADD COLUMN redacted_by_purge TEXT REFERENCES archive_purge_jobs(id) ON DELETE RESTRICT
    CHECK((redacted_hash IS NULL AND redacted_by_purge IS NULL) OR
      (length(redacted_hash)=64 AND redacted_hash NOT GLOB '*[^0-9a-f]*' AND redacted_by_purge IS NOT NULL));
  CREATE INDEX archive_source_blob_reference ON archive_sources(sha256);
  CREATE INDEX archive_part_blob_reference ON archive_parts(sha256) WHERE sha256 IS NOT NULL;
  CREATE INDEX attachment_cache_reference ON attachments(local_path) WHERE local_path IS NOT NULL;
  CREATE TRIGGER purge_deleted_digest AFTER DELETE ON emails BEGIN
    DELETE FROM digest_cache WHERE email_id=OLD.id;
  END;
`;
