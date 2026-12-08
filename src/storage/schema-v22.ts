/** Historical Graph copies retain their own local and provider-era identities. */
export const GRAPH_RECOVERY_SCHEMA = `
  CREATE TABLE graph_recovery_events (
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    plan_hash TEXT NOT NULL,
    evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
    resolved_at TEXT NOT NULL,
    PRIMARY KEY(account_id,plan_hash)
  );
  CREATE TABLE graph_historical_copies (
    account_id INTEGER NOT NULL,
    email_id INTEGER NOT NULL,
    canonical_email_id INTEGER NOT NULL,
    source_id TEXT NOT NULL,
    immutable_id TEXT NOT NULL,
    plan_hash TEXT NOT NULL,
    evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
    resolved_at TEXT NOT NULL,
    PRIMARY KEY(account_id,email_id),
    UNIQUE(account_id,source_id),
    CHECK(email_id<>canonical_email_id),
    FOREIGN KEY(account_id,email_id) REFERENCES emails(account_id,id) ON DELETE CASCADE,
    FOREIGN KEY(account_id,canonical_email_id) REFERENCES emails(account_id,id) ON DELETE RESTRICT
  );
  CREATE INDEX graph_historical_canonical ON graph_historical_copies(account_id,canonical_email_id);
  CREATE INDEX graph_alias_by_email ON graph_id_aliases(account_id,email_id,resource_type,immutable_id);
  -- The older alias table has a mailbox-wide source key. A moved message's
  -- archived copies can share attachment IDs, so recovery also records per-copy aliases.
  CREATE TABLE graph_recovery_aliases (
    account_id INTEGER NOT NULL, email_id INTEGER NOT NULL,
    resource_type TEXT NOT NULL CHECK(resource_type IN ('message','attachment')),
    source_id TEXT NOT NULL, immutable_id TEXT NOT NULL, local_id INTEGER NOT NULL,
    plan_hash TEXT NOT NULL,
    PRIMARY KEY(account_id,email_id,resource_type,source_id),
    FOREIGN KEY(account_id,email_id) REFERENCES emails(account_id,id) ON DELETE CASCADE
  );
  CREATE INDEX graph_recovery_attachment_alias ON graph_recovery_aliases(account_id,email_id,resource_type,immutable_id);
`;
