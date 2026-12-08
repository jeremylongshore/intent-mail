# Account access credentials

Status: **In development** under `intent-mail-e9i`.

The credential store, local administration commands, account-scoped storage
queries and isolated analytics query service are implemented. The
existing MCP, web, CLI mailbox and chat entry points have **not yet been wired
to this authorization layer**. Creating a credential does not secure those
entry points. The Bead remains open until enforcement and its cross-surface
acceptance tests are complete.

## Credential administration

The local archive owner can issue, inspect and revoke credentials. These are
local OS-owner operations; they are not exposed as remote administration tools.
The archive database must already contain the selected accounts.

```sh
intentmail access issue --label laptop --accounts 1 \
  --file "$HOME/.intentmail/credentials/laptop.token"
intentmail access list
intentmail access revoke <credential-id>
```

Issuance defaults to `read`, expires after 90 days, and requires explicit account
IDs. `--days` accepts 1–365. `--capabilities` accepts a comma-separated list of
`read,draft,write,send,sync,export,ai,contexts,manage-accounts,manage-rules`.
Capabilities do not imply one another. There is no wildcard or automatic access
to accounts added later. An empty account list is permitted only for a grant
containing exclusively `manage-accounts`, to support account registration.

The CLI writes the secret only to a newly created private file and prints grant
metadata. Existing files are never overwritten. A file-write failure rolls back
the database grant. If database commit fails after the file was written, the
file holds an unusable credential; it must be removed or replaced by the owner.

The future transport integrations will read a private file selected by
`INTENTMAIL_ACCESS_TOKEN_FILE`. The file reader rejects links, multiple hard
links, group/world permissions, unsafe parent paths, Git repositories,
malformed tokens and excessive size. It verifies the opened descriptor as well
as the path. No bearer token should be put in command arguments or committed.

## Authorization contract

Schema v9 stores a SHA-256 hash of each random 256-bit credential, metadata,
expiry, revocation time and explicit account memberships. Account deletion
removes membership; account IDs are never interpreted as email addresses or
provider message IDs. Existing mailbox records and earlier migration checksums
are preserved.

`withAccessToken()` validates a bearer credential and establishes an asynchronous
request context. Clients cannot supply a capability snapshot. `requireAccess()`
re-reads the durable grant at every protected boundary; `requireAccount()`
additionally validates the requested account and its active status. Multi-account
requests must select an account explicitly. `withAccount()` narrows the request
and prevents nested operations from widening it to another allowed account.

The request wrappers revalidate before returning results. A revoked or expired
credential cannot receive an in-flight response through those wrappers. Callers
must also check immediately before initiating provider writes or exports;
revocation cannot undo an effect that has already been dispatched.

This is an application authorization boundary, not a sandbox against arbitrary
JavaScript running with the archive owner's filesystem privileges. Issuance,
revocation and direct database administration remain trusted local operations.

## Storage and analytics isolation

Within an authenticated request context, shared storage services enforce account
ownership before retrieving messages and attachments, modifying records or
exporting data. Account constraints precede query counts, ordering and pagination.
Thread IDs and duplicate attachment hashes cannot join another account's records.
Audit queries require the referenced rule and message to belong to the same
selected account. Mixed-account deletion batches fail before the first mutation.
Account discovery follows the grant's allowlist, excludes disabled accounts and
honors an existing narrowed account context.

Internal storage operations without a request context remain trusted operations
for migrations, administrative code and collectors. Therefore the public handler
integration is essential; these storage changes alone do not authenticate callers.

`queryAccountAnalytics()` requires an authenticated account and creates a fresh
in-memory DuckDB database containing only that account's analytics metadata.
It excludes message bodies, raw headers, provider credentials and access grants.
The engine disables filesystem/network access and extension loading; configuration
is locked before running caller SQL. The parser requires exactly one SELECT
statement without parameters. Account filtering never depends on SQL text matching.

The service permits two concurrent queries, caps snapshot input at 64 MiB, gives
the engine 128 MB without disk spill, limits query text to 20,000 bytes, limits
results to 1,000 rows and 2 MiB, and interrupts queries after five seconds. Snapshot
loading has a separate five-second budget. Exceeding a budget fails the request;
it does not silently truncate source data or return partial aggregates. Raw query
64-bit integers serialize as decimal strings. Predefined summary DTOs instead
convert safe integers to JSON numbers and reject integers outside the safe range.

The existing `mail_analytics_query` tool still needs to be switched to this service
as part of the public-handler integration. It must not be treated as protected by
the new engine until that wiring and its direct-handler tests are complete.

## Evidence

`src/security/access.test.ts` exercises read-only defaults, all capability
denials, malformed credentials, explicit account selection, nested scope
restrictions, concurrent request isolation, expiry, revocation during awaits,
account disablement, malformed grants and revocation across reopen.

`src/security/credential-file.test.ts` exercises private file creation,
overwrite refusal, links, Git paths, permissive modes and malformed content.
`src/cli/commands/access.test.ts` runs the actual CLI against a synthetic private
database, checking metadata-only output, revocation and issuance rollback.

`src/security/storage-scope.test.ts` uses two synthetic accounts with shared
thread IDs and content hashes. It verifies scoped search/counts/limits, attachment
and audit isolation, deletion preflight, read-only mutation denial and Parquet
round trips. Actual-engine tests verify authorized SQL, blocked private-file
reads, zero outbound HTTP requests, memory/output limits and query interruption,
followed by a healthy subsequent query.

No live mailbox credentials were issued or mail moved for this implementation.
