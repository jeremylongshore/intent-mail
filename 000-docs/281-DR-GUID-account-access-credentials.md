# Account access credentials

Status: **Existing** account authorization and archive routing, implemented under
`intent-mail-e9i` and `intent-mail-obn`. Provider qualification remains in development.

The credential store, account-scoped storage, isolated analytics, all 45 MCP
tool handlers, MCP stdio transport, mailbox CLI and loopback HTTP API enforce authorization.
The browser accepts a session credential and lists only its authorized accounts.
Discord commands require a private per-user account binding, and notifications
require an additional explicit opt-in. These checks are exercised with synthetic
archives and transports; this is not a live Discord deployment or a qualification
of provider writes, durable drafts or send reconciliation.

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

The MCP stdio transport reads a private file selected by
`INTENTMAIL_ACCESS_TOKEN_FILE` at startup and on every request. The file reader rejects links, multiple hard
links, group/world permissions, unsafe parent paths, Git repositories,
malformed tokens and excessive size. It verifies the opened descriptor as well
as the path. No bearer token should be put in command arguments or committed.

## MCP and browser access

Configure the MCP process environment with the same private archive path used
when issuing the grant and the path to its credential file:

```sh
export INTENTMAIL_ACCESS_TOKEN_FILE="$HOME/.intentmail/credentials/laptop.token"
npm start
```

Build the server first with `npm run build`. MCP discovery omits tools outside
the grant's capabilities; invoking an omitted tool directly still fails.
Account-specific tools select the sole allowed account automatically, infer it
from authorized message/rule IDs, or require an explicit `accountId` when
selection is ambiguous. A mixed-account batch is rejected before any mutation.

For the development browser, run `npm run dev:web-api` and `npm run dev:web`.
Forward the web port over SSH, for example `ssh -L 3000:localhost:3000 dev-server`,
then open `http://localhost:3000` and enter a separately issued credential.
The Vite proxy connects to the loopback API on port 4787. Set
`INTENTMAIL_WEB_ORIGIN` to the exact browser origin if using another port or
origin. It defaults to `http://localhost:3000`; wildcards are rejected.

### Optional local call trace

Set `INTENTMAIL_TRACE_FILE` to a private file outside Git to record one JSON line
per MCP tool call: time, session, client name, tool, duration, search stage
durations, response bytes, result count, local message IDs and the message ID a
call opened. It never records queries, addresses, subjects, mail text or error
messages. Tracing is off by default and nothing is sent anywhere. The file is
created with mode `0600`; at 10 MiB it is renamed to `.1`, replacing the earlier
one. A trace failure prints one warning and does not affect the tool result.

Every API data route requires a bearer credential. Cookies are not accepted as
authentication. Non-loopback API binds are refused. The API checks Host and
Origin, accepts only JSON POST bodies up to 1 MiB, limits request rates and
concurrency, and returns `Cache-Control: no-store`. CORS preflight provides only
protocol metadata and does not expose mailbox data.

The browser keeps the credential in JavaScript memory and clears it on sign-out;
it does not write it to browser storage. A read-only credential opens archive
search. AI-enabled credentials can open daily review; mutation controls require
`write`. AI capabilities additionally require the account's model disclosure
policy. MCP, HTTP and Discord access each require a named client opt-in; existing
accounts default to denying those clients. Follow [guide 285](285-DR-GUID-account-disclosure-policy.md)
for owner configuration and the limits of local-only inference.

## Mailbox CLI and migration

Use the same private archive and credential environment for the terminal:

```sh
export INTENTMAIL_ACCESS_TOKEN_FILE="$HOME/.intentmail/credentials/laptop.token"
intentmail inbox --account 1
intentmail inbox --account 1 --json
intentmail search 'meeting' --account 1 --json
intentmail compose --account 1
```

`--account` can be omitted only for a credential with one authorized account.
Inbox, search, message IDs, thread contents and attachment metadata come from
SQLite. There is no implicit demo or process-wide Gmail/IMAP connector fallback.
An empty archive stays empty; missing credentials, inactive accounts and denied
operations return errors. Collect mail first with the account's synchronization
command. Demo data is available only through an explicit programmatic
`createDemoConnector()` call, never normal CLI initialization.

Composition requires `read,draft`; AI assistance additionally requires `ai`;
sending from compose additionally requires `send`. Read-state, star, archive
and trash actions require `write`. Opening a message does not mark it read.
Failed actions leave the displayed message in place and show an error. Terminal
callbacks capture their credential-file path and account, re-read the file per
operation, and revalidate the grant after asynchronous work.

This replaces the old environment-selected live-mail CLI. Legacy programmatic
provider connectors remain internal interfaces, while normal mailbox commands
use the archive adapter. Provider folder creation/deletion and provider-persisted
drafts are explicitly unavailable through this adapter; they no longer return
simulated success. Generic IMAP writes remain unsupported. Provider write/draft
and send-reconciliation qualification is tracked by `intent-mail-n9a`,
`intent-mail-o2v` and `intent-mail-56e`.

Keyword search now uses the shared bounded Boolean grammar across clients.
Address filters match whole addresses, and CLI JSON/MCP/HTTP expose versioned
metadata snapshots with continuation cursors. See the
[query and pagination guide](282-DR-GUID-shared-archive-search.md) for syntax,
compatibility changes and limits. This is not full Gmail query-language emulation.

`intentmail imap sync <accountId>` and `--watch` require `read,sync`. Watch mode
rechecks the durable grant before subsequent work and stops on authorization
denial instead of retrying forever. An existing IDLE wait may remain until its
poll deadline; revocation cannot retract a dispatched request. Watch captures
the credential at startup: restart it after rotating the credential file.
Registration, credential administration and configuration remain local-owner
administrative commands.

## Optional Discord access

Set `INTENTMAIL_DISCORD_BINDINGS_FILE` to a private JSON file outside Git,
with mode `0600` under a private parent directory. Example (synthetic user ID):

```json
{
  "users": {
    "111111111111111111": {
      "accountId": 1,
      "credentialFile": "/private/intentmail/discord-reader.token",
      "notifications": false
    }
  }
}
```

Issue a separate credential for each user, scoped to the selected account and
capabilities. The bot's normal token/client-ID configuration is also required.
No binding means no mailbox access, including direct command-handler calls.
Bindings and credential files are rechecked at response boundaries; removing a
binding, disabling its account, rotating its credential or revoking its grant
prevents subsequent disclosure. Replies are ephemeral and disable mentions.
The account comes from the authenticated Discord user, never a supplied mailbox
ID or process-global connector. `/inbox`, keyword `/search` and `/read` display
the same archive IDs as CLI, MCP and HTTP. Semantic search requires `ai`, and
compose requires `draft` plus `ai` for generation.

Notifications default to disabled. Setting `notifications: true` allows the
integration's notification manager to register that user for DMs; registration
and every delivery recheck access. A notification event supplies a local message
ID; sender, subject, preview and account identity are reloaded from the authorized
archive. Caller-supplied message text is ignored. Cached DM registrations are
bound to the grant and must be registered again after credential rotation.

Discord draft helpers require the active authenticated user's grant, keep drafts
separate by user/grant/account, and use that user's bound connector for sending.
Drafts are currently memory-only. The existing button/modal workflow is not yet
wired by the slash-command dispatcher; use the supported slash commands for
reading. Durable compose is tracked by `intent-mail-n9a`, and interaction completion by
`intent-mail-lnh.2`;
no live bot was enabled or message sent to validate these changes.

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
in-memory DuckDB database in an OS-isolated worker containing only that account's analytics metadata.
It excludes message bodies, raw headers, provider credentials and access grants.
The engine disables filesystem/network access and extension loading; configuration
is locked before running caller SQL. The parser requires exactly one SELECT
statement without parameters. Account filtering never depends on SQL text matching.
The engine settings are defense in depth, not the security boundary: the Linux
worker has its own network/process namespaces and cannot mount the host archive
or key files. No environment secrets are inherited. See
[guide 284](284-DR-GUID-analytics-os-isolation.md) for prerequisites and limits.

The service permits two concurrent queries, caps snapshot input at 64 MiB, gives
the engine 128 MB without disk spill, limits query text to 20,000 bytes, limits
results to 1,000 rows and 2 MiB, and interrupts queries after five seconds. Snapshot
extraction has a separate five-second budget. The parent also kills workers after
12 seconds total; OS limits bound address space, CPU, files and processes.
Exceeding a budget fails the request;
it does not silently truncate source data or return partial aggregates. Raw query
64-bit integers serialize as decimal strings. Predefined summary DTOs instead
convert safe integers to JSON numbers and reject integers outside the safe range.

`mail_analytics_query` now uses this service, including when its handler is
imported directly. Query failures return a generic error without SQL or private
filesystem paths. Gmail's dispatch adapter and Outlook's fetch boundary recheck
permissions before requests, including retries after backoff or token refresh.
Already dispatched provider effects cannot be undone by revoking a credential.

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

`src/security/tool-policy.test.ts` checks all 45 direct handlers, discovery,
authorized reads, mixed batches, rule preview, analytics and scoped exports.
`src/security/mcp-transport.test.ts` starts a real child MCP process against a
synthetic archive and checks discovery, credential-file rotation and revocation.
`src/web/server/api-server.test.ts` exercises real HTTP requests and direct route
calls, account isolation, read-only denial, origin/host checks, body limits,
revocation and rate limiting. Provider tests verify revocation during actual
Gaxios retry backoff and Outlook refresh without sending network requests.
Authorized AI tests use synthetic model replies to verify that shared thread IDs
and invented model IDs cannot expose another account's mail. Send routing tests
use stub transports and parse the generated MIME; they do not deliver mail.

`src/security/archive-connector.test.ts` verifies real archive IDs, scoped shared
threads and attachment metadata, whole-batch mutation preflight, empty accounts,
callback credential rotation and revocation. `cli-transport.test.ts` starts real
CLI processes and compares one fixture's IDs with MCP, HTTP routing and Discord.
`discord-access.test.ts` exercises all direct command handlers, private replies,
cross-account denials, draft isolation, response-time revocation and opt-in DMs
with stub transports. `tui-actions.test.ts` drives actual Ink keyboard input to
verify failed mutations do not appear successful. `ai-dispatch.test.ts` verifies
authorization at the real model router's dispatch and failover boundaries.
The IMAP entry-point test also verifies watch termination on revocation.

Schema 13 adds provider consent independently of these access credentials. Use
[guide 286](286-DR-GUID-headless-account-consent.md) for SSH consent, existing-account
renewal, explicit ingestion/export approval, and managed-account records.
