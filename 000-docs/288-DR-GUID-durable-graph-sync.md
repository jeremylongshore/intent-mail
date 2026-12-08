# Durable Microsoft Graph archive synchronization

Status: Existing implementation, qualified by `intent-mail-49n` at source commit
`dd132cad530aa5777086138c580eea060e269993`. Exact-source CI `48093587286` and
Security `48093587498` passed. Local validation: 740 tests passed, three skipped;
lint, typecheck, coverage and server/web builds passed. Synthetic qualification
does not certify a live mailbox.

## Scope and entrypoints

The Outlook adapter uses `/me/mailFolders/{id}/messages/delta` for initial and
incremental collection. There is no mailbox-wide message delta endpoint. Each
selected physical folder has an independent cursor. Discovery walks all root and
child folder pages with `includeHiddenFolders=true`; nested and hidden folders
are included by default. Existing deselection is preserved. Virtual search
folders are excluded because they are views over other folders. Discovery runs
again after each completed collection cycle to find added or removed folders.

MCP `mail_sync` and Outlook daemon polling use this same adapter. Polling includes
accounts that have never completed a sync. Repeat a bounded sync while `caughtUp`
is false. `forceInitial: true` starts a new discovery and reconciliation cycle;
omit it to resume existing progress. The legacy `initialSync` and `deltaSync`
methods delegate to the durable adapter; a supplied legacy account-wide token
is not trusted. Successful completion means the observed folder cycle finished,
not that no new mail can arrive afterward.

Archive consent, an active account, explicit ingestion approval and scoped
`read` plus `sync` capabilities are required. Provider calls are GETs except
the documented `POST /me/translateExchangeIds`, which converts identifier
formats without changing messages. The collector does not send, move, mark
read, patch or delete mailbox resources. ID conversion does not grant general
POST access or write/send capability.

## Durable state and transactions

Migration 14 adds account-scoped collection jobs, folder inventory generations
and legacy ID aliases. It does not replace the email or attachment tables.

| Job phase | Persisted progress | Completion condition |
| --- | --- | --- |
| `migrate` | Last converted local email ID and fixed starting upper ID | Existing message and attachment provider IDs are converted |
| `discover` | Root/child page queue, seen folder IDs, inventory generation | Every queued collection page is committed |
| `sync` | Selected folder IDs and current index | Every folder's pages and reconciliation finish |
| `ready` | Completed folder cycle | The next invocation starts fresh discovery |

Each folder's `sync_cursors` record stores its complete opaque Graph link,
`next` or `delta` phase, immutable identity marker, cycle, pending message IDs
and optional reconciliation bounds. A returned terminal delta link stays in
pending state until all IDs from that page commit. Partial delta records are
resolved with full message reads before storing bodies and attachment metadata.

Message data, source presence, attachment metadata, folder cursor and job
revision commit in one SQLite transaction. Fetching happens outside the write
transaction. A failed write rolls back the entire page; competing collectors
are rejected by revision comparison. A collector retains its exact committed
revision after saving pending work instead of combining stale data with another
collector's revision. Authorization is rechecked after awaited work and before
commit.

The account's legacy `delta_token` is not a canonical checkpoint. It and any
unqualified old success timestamp are cleared when the first durable job starts.
`last_sync_at` advances only when a collection cycle finishes, in the same
transaction as the finishing work. The compatibility result `deltaLink` is
empty; folder cursors are authoritative.

## Immutable identity and archive preservation

Every Graph request carries `Prefer: IdType="ImmutableId"`. Message identities
therefore survive moves within the same mailbox. A move updates source presence
without creating another local email row. Processing the destination before the
source removal does not erase destination membership. A remote deletion or
disappearing folder marks sources absent while retaining archived content.
Historical body/flag/label values are not evidence of current provider presence.

Legacy message and attachment IDs are converted in bounded batches through
`translateExchangeIds`. Conversion updates the existing rows and records aliases;
local email IDs, attachment IDs and cache paths survive. Incomplete translation
fails without advancing the migration. If multiple legacy records translate to
one immutable identity, `GRAPH_LEGACY_ID_CONFLICT` rolls back the batch and retains
both records. Provenance-preserving consolidation is tracked separately in
`intent-mail-m2h`; this collector does not silently delete either archive record.

Attachment metadata is fetched for every present message, including inline-only
messages whose Graph `hasAttachments` flag is false. All metadata pages must
succeed. Unchanged metadata preserves cached attachment references; attachment
failure blocks the page instead of silently claiming completion. Preserving
original MIME and downloading all attachment bytes remain separate archive work.

Immutable IDs are scoped to a mailbox. Moving into a separate archive mailbox or
exporting and reimporting mail can change identity. This adapter does not claim
coverage of another mailbox merely because it is associated with the same user.

## Bounds and recovery

A run defaults to 1,000 processed messages and 10 processing pages. Accepted
limits are 1–100,000 messages and 1–100 pages. Each message slice contains at most
100 IDs; a Graph delta page may persist at most 10,000 distinct pending IDs.
Folder discovery, identity conversion and cursor initialization also consume
processing pages. Message reads, attachment pagination and ID translation may
require additional requests, so these bounds are not a network-request limit or
wall-clock deadline. Global scheduler fairness and quotas belong to
`intent-mail-32o`.

Expired delta state (HTTP 410 or recognized Graph sync-state errors) starts
that folder's full enumeration and then rechecks previously archived sources,
including messages absent from the new listing. Each folder resets at most once
per invocation. Expired discovery restarts the bounded discovery cycle. A folder
404 removes its current inventory presence without deleting archived messages.
Malformed pages, repeated continuation links, invalid message identity and
attachment failures stop progress without silently skipping the affected page.

Links remain byte-for-byte opaque after validation. Continuations must stay on
HTTPS `graph.microsoft.com`, under `/v1.0/me`, in the same collection. Slash and
documented OData key syntax are accepted; opaque IDs remain case-sensitive.
Redirects are refused. Errors expose fixed codes rather than provider response
bodies or token-bearing URLs. `CURSOR_CONFLICT` means retry from saved state.

## Qualification evidence

`src/connectors/outlook/sync.test.ts` exercises the real Graph client, SQLite
migrations and storage under archive-only consent with synthetic HTTP responses.
It covers root/child/hidden discovery, restart, partial pages, opaque OData links,
partial delta records, moves, deletion, expired state, rollback, legacy identity
conversion and conflicts, inline/paginated attachment metadata, concurrent
collectors, revoked ingestion approval, account isolation, empty/disappearing
folders and the real MCP/daemon entrypoints. Its HTTP boundary rejects all
non-GET requests except ID conversion. No live credentials or mailbox writes are
used. Provider conformance at scale and live smoke qualification remain separate
programme gates.

Provider contracts checked 2026-12-08:
[folder message delta](https://learn.microsoft.com/en-us/graph/api/message-delta?view=graph-rest-1.0),
[delta pagination](https://learn.microsoft.com/en-us/graph/delta-query-messages),
[folder discovery](https://learn.microsoft.com/en-us/graph/api/user-list-mailfolders?view=graph-rest-1.0),
[immutable IDs](https://learn.microsoft.com/en-us/graph/outlook-immutable-id),
[ID translation](https://learn.microsoft.com/en-us/graph/api/user-translateexchangeids?view=graph-rest-1.0),
and [attachment listing](https://learn.microsoft.com/en-us/graph/api/message-list-attachments?view=graph-rest-1.0).
