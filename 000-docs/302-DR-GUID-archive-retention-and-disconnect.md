# Archive retention and account disconnect

Status: Account disconnect implemented; recoverable purge remains in development
under `intent-mail-th4`. This document does not declare the whole retention bead
complete. Publication and qualification receipts belong to that Bead.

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

Disconnect is not permanent erasure. The legacy staged message-deletion tool still
exists; it is not yet a reference-safe, recoverable purge of all archive artifacts.
The remainder of `intent-mail-th4` must bind purge to an authorized preview, handle
original and attachment references, recover from interruption, remove derived
content, and report retained backup/export copies and their expiry honestly.
Account disconnect alone is not evidence for those acceptance criteria.

## Verification

`src/storage/archive-retention.test.ts` uses an isolated private SQLite archive,
synthetic mail and actual original/attachment bytes. It exercises scoped authority,
retained FTS results and local reads, credential/session cleanup, repeated
disconnect, explicit resumption, late collector fencing and actual CLI subprocess
restart persistence. Existing OAuth, migration, health and scheduling suites cover
adjacent regressions. No live account or provider operation is used for these tests.

Local qualification on 2026-12-08 passed 995 tests with 9 skipped. Coverage passed
unchanged thresholds at 82.77% statements, 76.93% branches, 85.87% functions and
84.49% lines. Lint reported zero errors and 20 existing warnings; type checking
and server/web builds passed. Exact-source publication checks are recorded in
the Bead, independently of these local results.
