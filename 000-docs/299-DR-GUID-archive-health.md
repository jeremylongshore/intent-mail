# Archive coverage and recovery health

Status: In development until the implementation passes release qualification.
Owner: `intent-mail-9u5`. Date: 2026-12-08.

`intentmail doctor <accountId>` (alias `intentmail status <accountId>`) and the
`mail_health` MCP tool read a single authorized account. The CLI uses
`INTENTMAIL_ACCESS_TOKEN_FILE` with the `read` capability and an existing private
archive. It opens SQLite read-only, never creates a missing archive, and never
runs migrations. Use the normal upgrade process for an archive older than schema
23. The MCP entry point reads its already initialized archive.

Both return schema-versioned JSON. Numeric account ID is the only identity in
the report: no mailbox addresses, subjects, bodies, folder names, provider IDs,
paths, tokens, cursor links or raw error messages. Use numeric counters directly
in monitoring; do not add mail metadata to metric labels. CLI exit codes are 0
for healthy, 2 for attention required, and 1 for an unavailable/unauthorized report.
The command has no repair, token-refresh or provider request side effects. SQLite
can coordinate normal WAL read locks/sidecars; read-only does not mean ignoring
uncheckpointed committed data. Existing unsafe permissions are rejected, not fixed.

## Interpreting the report

| Field | Meaning and limit |
| --- | --- |
| `sync.lastAttempt` | Last admitted collector turn, with start/end and a fixed outcome. Local and provider maintenance have separate durable rows and cannot replace this record. A crashed or superseded running turn is `interrupted`. |
| `sync.lastDurableSuccessAt` | Account completion timestamp saved by collectors after committing the full selected cycle. It may predate the latest attempt. Legacy timestamps without native coverage do not prove a complete archive. |
| `sync.lagMs` | Age of that completion timestamp, not an estimate of the newest message at the provider. `null` means no recorded completion. |
| `coverage.state` | `complete`, `partial`, `unknown` or `invalid`, derived from local job/cursor/inventory evidence. Unresolved quarantine overrides complete. |
| `coverage.scope` | Selected folders for IMAP/Graph; a shared Gmail mailbox with explicit inclusion/exclusion of Spam and Trash. Complete always refers to this scope. |
| `coverage.folders` | Known, selected, complete, failed, excluded and missing counts. These are overlapping inventory observations, not a partition. Gmail label views share one mailbox checkpoint. |
| `coverage.progress` | Durable cycle position in folders or one Gmail mailbox. Discovery has an unknown total. This is not a provider message-count estimate or percentage of all lifetime mail. |
| `queue` | Live waiting turns for this account, IDs already saved in pending provider pages, and blocked/retry quarantine items. Unfetched remote pages are unknown; these counters are not a total remote backlog. |
| `auth.state` | Expired OAuth tokens are `refresh-due`; a durable auth failure is `reauthorization-required`. `not-probed` makes no claim that credentials work. No secrets are resolved or decrypted. |
| `disk` | Available space and inodes on the archive filesystem, sampled without a write probe. Does not measure a separate offsite backup target. |
| `backup`, `restore` | Latest executor report, previous reported-success age and whether evidence was recorded. Missing evidence is unverified. A failed latest run retains the previous success timestamp. |

Defaults: sync becomes stale after one hour, backup after 24 hours, restore drill
after 30 days. Disk is full at zero available bytes or zero available inodes;
low below 256 MiB or 5% available capacity. Filesystems without inode accounting
report inode capacity as `null`. These are diagnostic defaults, not RPO/RTO promises.
Each diagnostic contains a stable code and a specific operator action.

Provider state parsing is bounded to 8 MiB per job/Gmail cursor and an 8 MiB
aggregate of Graph cursors. Oversized or invalid state reports unavailable
coverage rather than a positive completion claim. The report reads a coherent
SQLite snapshot; it does not scan message bodies or verify every archived blob.

## Recovery evidence boundary

Schema 23 reserves one `recovery_health` observation per account and kind
(`backup`/`restore`), containing observation time, outcome, previous success time
and an optional SHA-256 evidence digest. There is no public endpoint to mark an
archive backed up or restored. The future backup/restore executors own producing
these receipts after their actual work; the table is not a backup implementation.

`reported-success` is deliberately not independent verification. This reader
always sets `independentlyVerified: false`, retains the unverified diagnostic,
and cannot return overall healthy while recovery evidence is unverified.
No receipt exists by default. A successful collector or an empty error log cannot
establish backup or recovery success. Clean-host restore qualification remains
required by the recovery epic.

`health_check` is separately labeled `server-liveness`, with `responsive` or
`storage-unavailable`. Its connector flags describe compiled capabilities, not
account configuration, complete collection, or recovery readiness.

## Validation boundary

Synthetic tests inject stale completion, partial turns, crashed owners, failed
folders, pending pages, quarantine, expired tokens, permanent auth failure, full
disk/inodes, missing/failed/stale recovery evidence and oversized state. They
exercise account/capability denial, canary non-disclosure, immutable token storage,
read-only SQLite, and both CLI names against a live WAL archive. Native Gmail,
Graph and IMAP collector tests compare the report with actual bounded progress
and completed cycles. No live mailboxes or deployment configuration are needed.
