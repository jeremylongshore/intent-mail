# Account access credentials

Status: **In development** under `intent-mail-e9i`.

The credential store and local administration commands are implemented. The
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

## Evidence

`src/security/access.test.ts` exercises read-only defaults, all capability
denials, malformed credentials, explicit account selection, nested scope
restrictions, concurrent request isolation, expiry, revocation during awaits,
account disablement, malformed grants and revocation across reopen.

`src/security/credential-file.test.ts` exercises private file creation,
overwrite refusal, links, Git paths, permissive modes and malformed content.
`src/cli/commands/access.test.ts` runs the actual CLI against a synthetic private
database, checking metadata-only output, revocation and issuance rollback.

No live mailbox credentials were issued or mail moved for this implementation.
