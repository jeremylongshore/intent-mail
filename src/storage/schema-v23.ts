/** Bounded, content-free observations. Provider cursors remain the coverage authority. */
export const HEALTH_OBSERVATIONS_SCHEMA = `
  CREATE TABLE sync_turn_health (
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('sync','local','provider-maintenance')),
    epoch INTEGER NOT NULL CHECK(epoch>0),
    started_at INTEGER NOT NULL CHECK(started_at>0),
    finished_at INTEGER CHECK(finished_at>=started_at),
    outcome TEXT NOT NULL CHECK(outcome IN ('running','complete','partial','finished','failed','cancelled')),
    failure_code TEXT CHECK(failure_code IN ('THROTTLED','TRANSIENT','AUTH_REQUIRED','SECRET_UNAVAILABLE','CONFIGURATION','CONTENT_BLOCKED','FAILED')),
    PRIMARY KEY(account_id,kind)
  );
  CREATE TABLE recovery_health (
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('backup','restore')),
    observed_at INTEGER NOT NULL CHECK(observed_at>0),
    outcome TEXT NOT NULL CHECK(outcome IN ('reported-success','failed')),
    last_success_at INTEGER CHECK(last_success_at>0 AND last_success_at<=observed_at),
    evidence_sha256 TEXT CHECK(evidence_sha256 IS NULL OR (length(evidence_sha256)=64 AND evidence_sha256 NOT GLOB '*[^0-9a-f]*')),
    PRIMARY KEY(account_id,kind)
  );
`;
