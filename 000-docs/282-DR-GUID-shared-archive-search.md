# Shared archive queries and durable result pages

Status: Existing implementation, schema 10. Scope: `intent-mail-nl5` and the
query compatibility gate for `intent-mail-obn`. All examples are synthetic.

## One local query language

Storage search, CLI/TUI keyword search, MCP `mail_search`, HTTP `/api/messages`
and Discord keyword search share the parser and SQL compiler. Searches read
SQLite; they do not fetch provider mail. Authorization constrains the selected
account before counts and ordering. An OR clause cannot widen that account.

Implicit AND and explicit AND bind more tightly than OR; NOT and unary minus
bind most tightly. Parentheses override precedence. For example:

```text
(invoice OR receipt) from:billing@example.invalid -has:attachment
"project deadline" folder:inbox after:2026-01-01T12:00:00-06:00
is:unread -label:Muted subject:"100%_budget"
```

`from:`, `to:`, `cc:` and `bcc:` compare complete mailbox addresses with SQLite
NOCASE (ASCII case folding). They do not match display names or address
substrings. Subject and filename filters match literal substrings; `%` and `_`
are not wildcards. Labels compare complete values. `folder:` and `in:` use
present source membership, matching the folder ID, name or role. Legacy labels
are a fallback only when the message has no recorded source memberships.
`in:anywhere` imposes no folder constraint.

Quoted text is an FTS token phrase, not byte-for-byte matching. The existing
Porter/Unicode tokenizer still controls stemming and tokenization. Raw FTS
operators are escaped as data. Unknown operators, incomplete groups/quotes,
missing operands and excessive inputs fail explicitly; there is no alternate
parser fallback. Quote literal text containing operator-like colons.

Calendar dates mean UTC midnight. Timestamps require seconds and an explicit
timezone. Impossible calendar/time values are rejected. `before:`/`after:`
are exclusive, while structured `dateFrom`/`dateTo` are inclusive. Relative
days/weeks/months/years use UTC calendar arithmetic, clamping month ends.
Structured filters AND with the complete textual expression.

## Metadata page contract

CLI `--json`, MCP, HTTP and Discord expose durable continuation. The web
archive uses the same cursor for **Load more**. TUI retrieval shares the query
compiler; its interaction/pagination work remains under `intent-mail-8fz`.

```bash
intentmail search '(invoice OR receipt) folder:inbox' --account 1 --json --limit 25
intentmail search --account 1 --json --cursor '<nextCursor>'
intentmail inbox --account 1 --json --limit 25
```

The JSON envelope is `schemaVersion: 1`, `emails`, `total`, `hasMore`, `limit`,
`offset`, `snapshotId`, `snapshotAt`, `expiresAt`, optional `nextCursor`, and
`freshness`. Each available hit contains its numeric local `id`, `accountId`,
`localRef`, sender/recipient metadata, subject, bounded snippet, flags, labels,
attachment presence and source references. Bodies and raw headers are omitted.
Freshness reports the recorded last sync and selected/observed folder counts;
a missing timestamp means unknown, not freshly synchronized.

Local references have the form
`intentmail://<archive-namespace>/accounts/<id>/messages/<id>`. The namespace
persists with the database and its backups. Source references retain folder,
epoch, provider ID, presence, cursor revision and observed time at capture.

The first request materializes authorized metadata in one SQLite transaction,
ordered by normalized message date descending, then local ID descending.
Continuation pins membership, order, metadata, page size and freshness for ten
minutes, including across process restarts. New messages do not appear halfway
through an existing result set. Updates appear on a new search. Deleting a
message or transferring its account redacts cached metadata immediately:
the old page keeps an `available: false` tombstone with only its local reference,
account and ID. This preserves pagination without exposing deleted content.

The HMAC cursor is bound to the issuing grant and selected account. Each page
rechecks authorization. Another credential cannot use it, even for the same
account. Send only cursor/account, optionally the unchanged limit, when
continuing. Expired or changed cursors require a new search. Offset remains a
compatibility input for a newly captured set; only continuation cursors preserve
a set across requests. Discord `/search keyword cursor:...` and `/inbox cursor:...`
accept the same cursor. Legacy `/inbox page:` starts a new snapshot.

## Limits and failure behavior

Queries permit 8,192 UTF-8 bytes, 256 tokens/AST nodes, nesting depth 16 and
1,024-character values. Public pages contain 1–100 hits. A snapshot allows
100,000 matches, 64 MiB serialized metadata, 64 KiB per hit and 256 source
memberships per message. Exceeding a limit fails the complete query; no matching
IDs or provenance are silently dropped. Internal storage callers retain bounded
offset reads with a 10,000-item maximum.

There are at most four outstanding snapshots per grant, 32 globally and
128 MiB of serialized cached metadata globally. These are payload limits, not
an exact bound on process RSS or database/WAL size. Snapshot construction uses
a bounded in-memory metadata buffer. Slot capacity is checked only
when a search spans more than one page; continuations remain retryable until expiry. Expired and
revoked snapshots are cleaned lazily on subsequent searches. There is no hard
SQLite wall-clock query deadline; scale/latency qualification remains in the
retrieval benchmark workstream.
A fifth multi-page search replaces that grant's oldest snapshot, whose cursor then
reports `INVALID_CURSOR`. One-page searches use no snapshot slot.

When a `mail_search` first page matches nothing, `closestMatches` adds up to ten
suggestions ranked by relevance. Any query word may match, and a name may stand in
for a full address. Negations, dates, folders, labels, flags and full addresses
still apply. `emails` and `total` keep reporting the exact result.

A message with only an HTML body is searched through plain text derived from that
HTML when it is stored. The HTML itself is unchanged. For messages archived before
this behavior, run `intentmail archive rebuild-html-text <accountId>` with a
`read,sync` grant. It never replaces an existing text body and can be rerun; the
next semantic search re-embeds the updated messages.

HTTP returns constant errors: `INVALID_QUERY`/`INVALID_CURSOR` with 400,
`SEARCH_BUDGET_EXCEEDED` with 429. Credentials remain subject to the existing
transport rate and request limits. HTTP exact filters include addresses, subject,
folder, thread and date bounds; flags/labels and exclusions are comma-separated,
and `hasAttachments` accepts only `true` or `false`. For labels containing
commas, use a quoted `label:` in `query` or MCP's structured array.

## Migration and verification

Older CLI search JSON used `results`; scripts must now consume `emails` and
check `schemaVersion`. CLI inbox JSON no longer exposes full message bodies.
Whole-address matching replaces partial address filters. Boolean precedence is
now conventional AND-before-OR. MCP's `useGmailSyntax` switch is accepted for
compatibility but does not select a different language. This bounded grammar
does not promise full Gmail query-language compatibility.

Schema 10 adds private snapshot tables and repairs the historical FTS update/
delete triggers using OLD values, then rebuilds the index transactionally.
Earlier migration SQL and checksums remain unchanged. Rebuild duration depends
on archive size; the migration needs the database write lock. The repair follows
[SQLite's external-content FTS5 guidance](https://sqlite.org/fts5.html#external_content_tables).

Evidence is in `query-to-sql.test.ts` (real SQLite Boolean/Unicode/filter oracle),
`archive-search.test.ts` (snapshot mutation, revocation, expiry, provenance and
resource limits), `account-model.test.ts` (frozen-schema upgrade and stale-index
repair), `cli-transport.test.ts` (real process and cross-client parity), and
`api-server.test.ts` (authenticated HTTP pagination and safe errors). All mail,
credentials and database fixtures used by these tests are synthetic and private.
