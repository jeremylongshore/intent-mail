# Complete IMAP folder discovery and reconciliation

Status: Existing implementation, qualified by `intent-mail-fpj` at source commit
`7bc0eb45864c7a40446cbd7eb5c73e534e070a63`. Exact-source CI `48099775364`, including
the Dovecot job, and Security `48099775559` passed. Local validation: 749 tests
passed; nine ordinary-suite skips include the six Dovecot cases that passed in
their separate run. Lint, typecheck, coverage and server/web builds passed.
This contract does not certify a live mailbox or a complete backup.

## Folder selection and history scope

IMAP discovery reads the complete LIST hierarchy, including SPECIAL-USE folders,
localized names and nested/custom paths. It does not require an English Sent
folder. Every selectable folder is included by default. Nonselectable hierarchy
containers are reported as excluded. A previously deselected folder remains
deselected unless an explicit profile selection overrides that choice.

The existing private profile supports exact folder paths:

```json
{
  "sync": {
    "backfillDays": 30,
    "folderSelection": {
      "include": ["INBOX", "Gesendet", "Projects/Work"],
      "exclude": []
    }
  }
}
```

This is the `sync` portion of a full registration profile. Omit `include` to
select every discovered selectable folder except explicit exclusions. An empty
`include` selects none. Exclusions take precedence. Names are exact provider
paths, not glob patterns; IMAP INBOX uses its canonical uppercase name. An
explicitly included path missing from LIST is a reported failure, not silent
success. The legacy `sentFolder` option is only a role hint for servers without
SPECIAL-USE metadata; it no longer limits collection to two folders.

Re-registering a profile may change `folderSelection`; this starts a new cycle
and preserves existing archive rows and cursors. Source identity and the initial
history window remain locked after collection begins. Without an explicit profile
selection, existing per-folder deselection is preserved. Turning selection off
does not delete already archived content.

All-folder discovery does not mean all-time history. The configured initial
INTERNALDATE window still applies independently to each newly scanned folder or
UIDVALIDITY generation (30 days by default). Its cutoff persists across restart.
After backfill, newly assigned UIDs are collected even if their internal date is
older. Selection and freshness describe only this declared archive scope.

## Durable cycle and page commits

Migration 15 adds `imap_sync_jobs`, `imap_folder_inventory`, and the optional
`message_sources.provider_flags` field. Existing profiles, email rows, source
identities and provider cursor formats are preserved.

A job snapshots selected folder paths and a cycle ID. Its index advances only
after a folder completes, is deliberately excluded or reports a failure.
Partial work resumes at that index after process or database restart, so a
bounded run does not repeatedly start at INBOX. Each folder captures an upper
UID and a fixed upper local source ID for the cycle.

New-message pages search explicit numeric UID ranges and fetch bounded literals
with BODY.PEEK. The next phase rechecks previously known source UIDs using
UID/FLAGS metadata only. Missing UIDs mark source presence absent; changed flags
update the local standard flags and retain all original provider flags, including
custom keywords. Bodies and attachment cache references are not rewritten by
metadata reconciliation. The portable metadata sweep works with and without
CONDSTORE; a conditional-fetch optimization is not claimed.

Messages, source presence/flags, attachment metadata, cursor revision, job
revision and coverage commit together in SQLite. Fetching happens before the
transaction. Failed page writes roll back the page. Revision checks reject a
stale collector rather than applying its data to a peer's newer checkpoint.
Ingestion approval and account access are checked again after awaited work.

A UIDVALIDITY change starts a bounded rescan. Prior generation sources become
absent when the replacement generation commits; their archive rows remain.
Folder disappearance or rename retains old provenance and reports the old path
as missing. A new path gets its own source identity. Identical mail in several
folders remains separate source evidence. Logical duplicate grouping and
cross-generation identity consolidation remain `intent-mail-m2h` work.

## Coverage and failure behavior

CLI sync output and MCP `mail_sync` expose a per-folder `coverage` array:

| Status | Meaning |
| --- | --- |
| `pending` | Selected and queued in this cycle |
| `partial` | A durable page committed; more work remains |
| `complete` | This folder's captured UID and metadata bounds finished |
| `excluded` | Selection or provider NOSELECT/NonExistent state excludes it |
| `missing` | A previously discovered path was absent from the latest LIST |
| `failed` | A selected folder could not finish; `reason` is a fixed diagnostic code |

Coverage retains each folder's last completion time. It does not claim current
presence for an excluded folder. Previously archived content survives removal,
exclusion and provider deletion.

Folder failures retain the prior page cursor and allow healthy folders to
progress. The next cycle retries failed folders. `caughtUp` is false when any
selected folder failed or work remains; MCP returns `success: false` for reported
failures, and one-shot CLI sync exits nonzero. A failed LIST aborts discovery
without marking existing folders missing. Revoked access or ingestion approval
stops the run instead of being downgraded to a recoverable folder failure.

The account's `last_sync_at` advances only when all selected work in the observed
cycle completes without failures. It is not a guarantee that no later message
or flag change exists. Messages deleted before their first successful body read
cannot be recovered by this collector.

## Work bounds and continuous collection

`maxPages` now bounds the entire run across all folders (default 20), rather than
allocating that many pages independently to every folder. `maxMessages` bounds
both new-body and known-source metadata processing (default 1,000). A page holds
at most `pageSize` records (default 50, maximum 100). Existing UID-window and
literal/page-byte limits remain enforced. Folder snapshots are limited to 10,000
paths; IMAP LIST itself is not a paginated protocol operation. These limits are
work bounds, not a wall-clock timeout or global fairness guarantee.

Watch mode resumes healthy partial work promptly and delays retries after a
reported failure. Once caught up, it observes one selected folder with IDLE
(prefer INBOX) and polls all selected folders on the configured interval. Flags,
expunges and new-message events wake IDLE. Servers without IDLE use polling.
The application never uses SELECT, STORE, MOVE, COPY, APPEND or EXPUNGE for
collection. Original MIME/attachment-byte preservation, unified scheduler
fairness and supervised recovery remain separate programme work.

## Reproducible qualification

The wire fixtures in `src/connectors/imap-sync.test.ts` cover discovery, selection,
failed folders, flag/keyword changes, expunges, rollback, stale collectors,
revocation, MIME bounds and IDLE/polling. The real-server suite in
`src/connectors/imap-dovecot.test.ts` runs against the official Dovecot 2.4.5 image,
pinned by manifest digest. It verifies localized Sent, nested and renamed folders,
copied originals, flag changes, expunges, database restart, UIDVALIDITY reset,
account scope and the actual MCP sync route. Both extension-present and
IDLE/CONDSTORE-absent configurations run.

```bash
docker pull dovecot/dovecot@sha256:6b9904b24238f93539a54e409a0b93afe19fe03775844102a17b45a79e2d4ff5
npm run test:imap-dovecot
```

The fixture uses temporary synthetic credentials and certificates, loopback-only
ports, ephemeral container mail storage and a read-only root filesystem. Test
setup mutates only its own synthetic mailbox through a separate administrative
connection. Collector connections pass through a trusted TLS command observer;
compression is omitted from the fixture capability list so every command can be
asserted. Before/after provider flag snapshots prove BODY.PEEK leaves flags
unchanged. The six-case suite is a separate required CI job; ordinary tests skip
it rather than silently substituting a mock when Docker is unavailable.

Provider contracts checked 2026-12-08:
[Dovecot containers and TLS](https://doc.dovecot.org/2.4.5/installation/docker.html),
[capability configuration](https://doc.dovecot.org/2.4.5/core/summaries/settings.html#imap_capability),
[ImapFlow fetching](https://imapflow.com/docs/guides/fetching-messages/),
and [mailbox locks/read-only access](https://imapflow.com/docs/guides/mailbox-management/).
