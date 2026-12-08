# Durable Gmail archive synchronization

Status: Existing implementation, qualified by `intent-mail-5fd` at source commit
`154999ba684ec0481238b3cab977a737aedb8171`. Exact-source CI `48086469005` and
Security `48086468364` passed. Local validation: 721 tests passed, three skipped;
lint, typecheck, coverage and server/web builds passed. Synthetic qualification
does not certify a live mailbox.

## Archive scope and entrypoints

Gmail synchronization reads the entire selected mailbox, including archived mail,
Sent, drafts and user labels. Spam and Trash are included by default. The optional
`mail_sync.includeSpamTrash` boolean persists with the mailbox cursor. Changing
it starts reconciliation; excluding a message does not erase previously archived
content. Per-label folder rows describe Gmail label membership; they are not
independent Gmail history cursors or a per-label selection interface.

Example MCP arguments (use an authorized account ID):

```json
{"accountId": 1, "maxMessages": 1000, "includeSpamTrash": true}
```

Repeat `mail_sync` while `caughtUp` is false. `forceInitial: true` deliberately
starts a fresh scan; omit it when resuming an interrupted scan. The archive
consent profile and explicit account ingestion approval are required. Sync calls
only profile, label, message-list/get, MIME body-part and history GET endpoints. It does not
modify labels, mark mail read, send, trash or delete provider messages.

The public tool, daemon polling and push handlers all call the same durable sync
adapter. Push history IDs are wake-up hints, never stored checkpoints. Polling
also resumes incomplete Gmail work when push is enabled. A processed push receipt
means a bounded run succeeded, not necessarily that the archive caught up.

## Checkpoint state and atomic writes

One `sync_cursors` record, keyed by `(account_id, gmail:mailbox)`, owns Gmail
progress. Existing IMAP and Graph cursor formats remain compatible. Gmail
cursors without a phase, and legacy `accounts.last_history_id` values without a
canonical cursor, trigger reconciliation rather than assuming a complete archive.
Unqualified legacy success metadata is cleared atomically when the canonical scan starts.

| Phase | Durable state | Completion condition |
| --- | --- | --- |
| `backfill` | Pre-list profile history anchor, scope and list page token | Message listing has no next page |
| `reconcile` | Last checked local email ID and a fixed pre-scan upper ID | All previously archived messages have been checked |
| `history` | Original anchor, history page token, any unprocessed IDs and the page's terminal history ID | Every history page and pending message has committed |
| `ready` | Last fully committed history checkpoint | This run observed no remaining history page |

The profile history anchor is captured before listing any message. History replay
therefore covers arrivals and label changes during the scan. The anchor itself
is not evidence of completed backfill. Only a terminal history page updates
`accounts.last_history_id` and `last_sync_at`, inside the same transaction as its
message/source writes. `newHistoryId` reports that last completed checkpoint;
it is empty during a first incomplete backfill.

Each page fetches and parses outside SQLite, then atomically commits messages,
attachment metadata, source membership and cursor revision. Storage failures roll
back the entire page. Provider and parse failures keep the failed work retryable.
A competing collector invalidates the stale revision instead of allowing a stale
page to overwrite newer progress. Large history pages persist their remaining
message IDs so a restart can resume within the page. Duplicate notifications and
replayed IDs reuse account/message and account/folder/source keys.

A source record is retained for the mailbox and each observed label. Remote
404/deletion or exclusion marks existing source membership absent. Archived
message content remains available; its historical labels are not evidence of
current provider presence. Unchanged attachment metadata preserves existing local
attachment IDs and cache paths. Downloading and preserving original MIME or
attachment bytes is separate archive work.

## Bounds and recovery

A run defaults to at most 1,000 message fetches and 10 processing pages. The
adapter accepts `maxMessages` from 1 to 100,000 and `maxPages` from 1 to 100;
the public tool exposes the message limit. A processing page fetches at most 100
messages sequentially; external text MIME parts require additional read requests. Stored history work is capped at 10,000 distinct IDs per
provider history page; a larger response fails without moving the history anchor.
These are work bounds, not a wall-clock deadline or a claim about peak memory for
arbitrarily large provider message bodies.

History 404 starts a bounded full reconciliation using a new pre-list profile
anchor. Previously archived records are rechecked individually, including those
missing from the new listing, so stale source membership is corrected. Invalid
continuation tokens restart the scan. Automatic restart happens at most once per
run. Persistent malformed responses fail without silently skipping messages.
`GMAIL_SYNC_INCOMPLETE` is safe to expose publicly; `CURSOR_CONFLICT` asks the caller
to retry from the current saved checkpoint.

`caughtUp` describes observed provider history, not a permanent guarantee that no
new message can arrive. Gmail history retention is finite, and no connector can
recover content deleted before it was ever fetched. Live mailbox qualification,
long-running quota/performance testing and continuous-operation evidence remain
separate programme gates.

## Qualification evidence

`src/connectors/gmail/sync.test.ts` uses the real Gmail SDK client, real SQLite
migrations/storage, archive-only consent and scoped credentials. Its synthetic
HTTP boundary rejects every non-GET request. Fixtures exercise restarts,
pagination, arrivals absent from the backfill listing, empty and BCC-only mail,
quoted addresses, unlabeled mail, external text MIME parts and charsets, label changes across pages, deletion, large history pages,
history/token expiry, rollback, transient/malformed responses, competing
collectors, policy revocation, attachment identity, scope changes and the real
MCP/push/poll entrypoints. No live account or mailbox is used.

Provider contracts checked 2026-12-08:
[Gmail synchronization](https://developers.google.com/workspace/gmail/api/guides/sync),
[history pagination and expiry](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.history/list),
[external MIME body parts](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages.attachments),
and [message listing and Spam/Trash selection](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list).
