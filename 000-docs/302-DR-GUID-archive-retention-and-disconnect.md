# Archive retention, account disconnect and recoverable purge

Status: Implemented in source under `intent-mail-th4`; publication and qualification
receipts belong to that Bead. This guide does not claim a live deployment, production
soak or independently verified backup expiry.

## Collection and local archive lifetime

Schema 24 adds a durable account retention record. The default policy is
`retain-until-purge`: source disappearance, stopping collection and disconnecting
an account do not expire the local archive. Existing collector tombstones and
source history retain their prior behavior. Migrations 1–23 remain unchanged.

The local disconnect operation leaves the account active for authorized local
reads. It preserves messages, originals, attachment blobs, source cursors, folder
state and search indexes. It clears locally stored OAuth access/refresh tokens,
increments the credential revision, marks stored provider consent revoked, expires
pending OAuth exchanges, and disables the local push-watch flag. It fences current
collectors by advancing the durable lease epoch and clearing their ownership and
queued entries. A late collector result cannot commit under its previous lease.
The separate IMAP IDLE lease is revoked too; a held watcher receives cancellation
by its next ten-second heartbeat. The daemon removes disconnected collectors and
excludes disconnected accounts from provider polling and push processing.

Disconnect is local. It does not call the provider to revoke its OAuth grant,
cancel an existing provider-side watch subscription or delete remote mail. IMAP
configuration and its external secret reference remain stored; referenced secret
files and secret-manager values are not deleted. Provider collection is denied
while disconnected even if those credentials remain valid externally.

Local reading, search and derived-state maintenance remain available. `doctor`
reports retention state and `COLLECTION_DISCONNECTED`, with authentication state
`disconnected`, instead of misreporting intentionally cleared tokens as an
unexpected missing-credential failure. Historical coverage and freshness evidence
remain visible.

## SSH workflow

Use the existing private `INTENTMAIL_ACCESS_TOKEN_FILE`. State inspection needs
account-scoped `read`; disconnect and resume additionally need `manage-accounts`.

```sh
intentmail archive retention 1
intentmail archive disconnect 1
intentmail archive retention 1
intentmail doctor 1
```

For Gmail or Microsoft Graph, renew consent using the existing authorization flow
before resuming collection. IMAP requires a configured profile; actual credential
validity is checked by the next collection attempt. Resume does not grant archive
ingestion permission or reset a provider throttle/backoff deadline.

```sh
intentmail archive resume-collection 1
```

Repeated disconnect is idempotent. If a new authorization flow replenished local
credentials while the account remained disconnected, another disconnect clears
those credentials too while preserving the original disconnect timestamp. The
legacy internal `deleteAccount` function now delegates to disconnect and cannot
cascade-delete the archive.

## Purge boundary

Schema 25 adds durable preview/cleanup jobs, source suppression and account content
revisions. Migrations 1–24 remain unchanged. Purge requires account-scoped `read`
and the separate `purge` capability; ordinary `write`, `sync` or `manage-accounts`
authority is insufficient. Existing credentials do not acquire the new capability
automatically. Use the scoped credential issuance workflow to create a dedicated
purge credential and keep it in a private `INTENTMAIL_ACCESS_TOKEN_FILE`.

Preview explicit message IDs or unbound original-source IDs. The response lists
all affected messages, source versions and attachment IDs, object counts and
retained-copy limits. A bound source requires selecting its message too; removing
a Graph canonical copy requires selecting its historical dependents. Shared
objects can remain because another message or account still references them.

```sh
intentmail archive purge-preview 1 --emails 42,43
intentmail archive purge-preview 1 --sources 99
intentmail archive purge-commit 1 PLAN_ID --confirm PREVIEW_FINGERPRINT --limit 100
intentmail archive purge-status 1 PLAN_ID
```

The preview expires after ten minutes. Confirmation must match its fingerprint;
changed messages, attachments or source metadata require a fresh preview. The
first commit transaction removes the selected local rows and records cleanup
assets durably before unlinking any files. It also fences active collection leases
and records identities excluded from future local collection. SQLite must use
`synchronous=FULL` or stronger; weakened durability fails before deletion.

Gmail and Graph suppression follows the account's provider message identity across
folders. IMAP suppression follows folder, UIDVALIDITY and UID. A new UIDVALIDITY,
delivery, copy or reimport with a different identity can represent new mail and is
not a content-wide ban. Retained Graph canonical messages remain collectible when
only an old historical copy is purged. Purge does not delete provider mail or revoke
provider access. `deleteFromProvider=true` is rejected.

Cleanup removes unreferenced originals/parts and recognized managed attachment
cache files, checking global live references under the SQLite writer lock. It
removes SQLite FTS and persistent DuckDB rows, redacts retained search-page
payloads and selected Graph recovery metadata, and invalidates account digest
summaries. The digest revision fence rejects an AI result computed across a purge
and prevents late cache publication. Redacted Graph recovery evidence has its own
verified hash and purge receipt; the original plan hash remains an identifier.

The receipt deliberately retains content-free IDs, hashes, counts and source
suppression identities. Logical removal does not promise forensic disk erasure:
database free pages, WAL, filesystem snapshots and external copies can retain old
bytes. Staging backups and attachment exports remain, with known-copy counts and
`expiry: null`. Other exports/backups are `untracked`; there is no invented expiry
date or claim that copies held by an AI provider were recalled.

## Recovering interrupted cleanup

Each resume processes at most 500 queued assets (default 100). A job stays
`purging` until its indexes and all queued assets are handled. Discover interrupted
jobs after a lost terminal or process crash:

```sh
intentmail archive purge-list 1
intentmail archive purge-resume 1 PLAN_ID --limit 100
intentmail archive purge-status 1 PLAN_ID
```

Repeat resume until the response is `complete`. Repeating a completed commit or
resume is idempotent. A replacement authorized purge credential can resume a job
after the original credential is revoked. List supports `--state`, `--limit`
(1–100, default 20) and `--after-id` using the returned `nextAfterId`.

`doctor` reports `ARCHIVE_PURGE_PENDING` with the account's pending-job count.
Managed analytics refuses access while any cleanup remains pending in the shared
archive; resume reconciles the mirror before reopening it. Unsafe paths fail
closed and leave the journal resumable. Fix the underlying owned-path problem
before retrying; never replace a live lock file to unblock cleanup.

The MCP `mail_commit_deletions` tool exposes `preview`, `commit`, `resume`, `status`
and `list` phases with the same authority and fingerprint rules. The old boolean
`confirm` request and direct internal deletion entry points cannot bypass preview.
Preview accepts at most 100 email IDs and 100 source IDs, with bounded expansion
to 5,000 related rows/assets and a 16 MiB fingerprint input; split oversized work
into smaller selections while keeping required historical dependents together.

## Concurrent archive operations

The purge foundation serializes managed analytics operations across processes
using an owned, private `indexes/analytics.lock` file and Linux `flock` from
`util-linux`. Acquisition waits at most 15 seconds, then fails with
`ARCHIVE_LOCK_UNAVAILABLE`. The runtime container includes this utility. A missing
utility or unsafe state path fails closed. Never remove or replace a lock file
while the archive is in use: a different inode would create an independent lock.

The parent process retains the locked file descriptor after the helper exits.
Kernel cleanup releases it on process death; no stale PID guessing or lock-file
deletion is needed. Managed sync captures its SQLite snapshot after acquiring the
lock. Analytics queries, Parquet exports and their MCP handlers use the same
session boundary. The native DuckDB connection closes before unlock, allowing
another process to open the database while the first MCP process stays alive.
Nested work shares the session; asynchronous work that outlives it is rejected.

Trusted SDK maintenance using low-level DuckDB APIs must enclose its complete
snapshot/read/write sequence in `withAnalyticsArchive`. Those raw APIs remain
available for private custom-database maintenance and binding qualification; they
do not independently establish an archive session. All application callers use
the managed boundary. Custom user SQL retains its separate disposable sandbox.

Original and attachment capture stage and fsync bytes first, then publish them
and register their references inside one SQLite immediate writer transaction.
A failed metadata transaction can leave an unreferenced complete object; it
cannot advertise a missing object as complete. The synchronous publication
callback cannot be reused later. Attachment-cache writers re-read their row
after asynchronous preparation and publish their bytes and pointer under the
same writer lock, so a deleted attachment cannot receive a late cache write.

Purge uses these same barriers. A writer can stage bytes concurrently, but object
publication and reference registration cannot interleave with reference checking
and unlinking. File deletion fsyncs its parent before committing the asset receipt;
a crash between unlink and receipt safely retries the missing-file operation.

## Verification

`src/storage/archive-retention.test.ts` uses an isolated private SQLite archive,
synthetic mail and actual original/attachment bytes. It exercises scoped authority,
retained FTS results and local reads, credential/session cleanup, repeated
disconnect, explicit resumption, late collector fencing and actual CLI subprocess
restart persistence. Existing OAuth, migration, health and scheduling suites cover
adjacent regressions. No live account or provider operation is used for these tests.

`src/storage/archive-purge.test.ts` exercises real SQLite/DuckDB, MCP and CLI
operations, scoped preview confirmation, stale plans, durability refusal, shared
objects, unsafe paths, and SIGKILL both after durable selection and after unlink
before receipt. Cross-process publication tests cover both sides of cleanup.
Native connector suites prove rescan suppression without provider deletion;
`purge-derived.test.ts` delays a real digest operation across purge and verifies
that neither its old response nor cache is published. These fixtures are synthetic
and do not operate on live mailboxes.

Full purge qualification passed 1,023 tests with 9 skipped across 78 files,
including two opt-in suites skipped in the default run. Coverage passed unchanged
thresholds at 83.57% statements, 77.49% branches, 86.65% functions and 85.41% lines.
The separate pinned Dovecot run passed all six tests. Lint reported zero errors
and 20 existing warnings; type checking and server/web builds passed. These local
results are distinct from the exact-source remote CI receipts recorded in Beads.

Local qualification on 2026-12-08 passed 995 tests with 9 skipped. Coverage passed
unchanged thresholds at 82.77% statements, 76.93% branches, 85.87% functions and
84.49% lines. Lint reported zero errors and 20 existing warnings; type checking
and server/web builds passed. Exact-source publication checks are recorded in
the Bead, independently of these local results.

The subsequent concurrency foundation passed 1,004 tests with 9 skipped across
76 files. Coverage remained above unchanged thresholds: 82.86% statements,
77.02% branches, 85.97% functions and 84.59% lines. Lint, types and both builds
passed. Process fixtures prove mutual exclusion, kernel release after SIGKILL,
native database handoff while the original process stays alive, nested session
and failure recovery, expired session refusal, publication rollback and refusal
of a late cache write after attachment deletion.

The container smoke test runs as UID 1000 with networking disabled and a read-only
root filesystem. It exercises real kernel locks, native DuckDB access from a
second process, blob round trips and SQLite:

```sh
docker build -t intentmail-archive-lock-check:local .
docker run --rm -i --network none --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,size=128m \
  intentmail-archive-lock-check:local node --input-type=module \
  < tests/helpers/archive-container-smoke.mjs
```
