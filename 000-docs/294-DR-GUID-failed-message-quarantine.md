# Failed-message quarantine and explicit retry

**Subsequent implementation:** [Guide 296](296-DR-GUID-account-failure-recovery.md) supplies the durable account failure policy and recovery controls described as remaining below. Historical validation counts in this guide refer to its original milestone; current acceptance status is in Beads.

**Existing implementation:** schema v18 records deterministic message failures for Gmail, Microsoft Graph and IMAP. **In development:** the complete scheduler in Bead `intent-mail-32o` still needs durable account failure backoff and permanent-failure classification. [Guide 295](295-DR-GUID-gmail-throttle-deadlines.md) covers Gmail throttle extraction. This guide does not certify the full scheduler or operational soak.

## Failure boundary

A malformed, truncated, oversized or inconsistent message stops its page before its checkpoint advances. Its account, folder, source epoch and remote ID identify one durable quarantine record. Records contain a fixed reason code, failed-attempt count, timestamps, status and eventual resolution. They do not contain message bodies, credentials or arbitrary provider exception text. Remote IDs and folder names are private account metadata and require scoped read access.

The first deterministic failure records `blocked` and reports the original sanitized provider-sync failure. Subsequent attempts return `SYNC_ITEM_QUARANTINED` before fetching that ID. Transient transport failures, throttling, missing credentials, revoked permissions and cancellation do not classify an arbitrary message as malformed. IMAP continues other folders; other accounts retain their independent scheduler turns. Gmail and Graph retain the failed folder page and can stop that account's current turn.

Quarantine is not a discard queue. A blocked page is not silently skipped. An account with unresolved quarantine records does not report `caughtUp: true`, including when a provider listing no longer returns the failed ID.

## Operator commands

Use the private credential file configured by `INTENTMAIL_ACCESS_TOKEN_FILE`:

```sh
intentmail sync failures 1 --limit 100
intentmail sync failures 1 --after-id 123 --include-resolved
intentmail sync retry 1 123
```

Account and failure IDs above are examples. The list response provides `nextAfterId` when another page exists; page sizes range from 1 to 500. Listing needs `read`; retry needs `read` and `sync`. MCP exposes the same operations as `mail_sync_failures` and `mail_sync_retry`, with explicit tool policies. Unknown and foreign failure IDs have the same access-denied response.

Retry changes `blocked` to `retry` for the next normal sync; it does not start a network request, reset a cursor, shorten a provider retry deadline or grant mailbox write permission. It is refused while another worker owns the account. Repeating the request is idempotent. Run the usual collector or `mail_sync` after queuing a retry.

## Replay and resolution

Each adapter prioritizes bounded explicit retries in the relevant folder. A successful read alone cannot clear quarantine. Resolution shares the SQLite transaction that stores content or records the verified source outcome; rollback retains the retry record and the old cursor. An explicit repair page can store a repaired item while leaving the original checkpoint unchanged; normal paging subsequently replays and advances that checkpoint.

Resolution values are deliberately distinct:

| Resolution | Evidence |
| --- | --- |
| `stored` | The parsed message and its source identity committed durably. |
| `absent` | A direct provider read confirmed deletion, movement out of the folder, or exclusion from the selected Gmail scope. This does not mean the original was archived. |
| `superseded` | IMAP confirmed a different UIDVALIDITY, or complete folder discovery confirmed a source outside the current folder scope. This does not mean the original was archived. |

Gmail and Graph direct retries cover IDs that disappeared from a later listing. IMAP retries use both UIDVALIDITY and UID, preventing reuse of an old UID from identifying a different message. A removed or excluded folder only clears a failure after an explicit retry acknowledges the superseded source; blocked records otherwise remain visible. Temporarily inaccessible folders remain failures. Resolved records remain available through `includeResolved`.

These are parsed-content archive guarantees. Original MIME retention and restore qualification remain separate programme deliverables.

## Qualification

Synthetic tests exercise restart persistence, no refetch while blocked, repeated failed retries, fixed-code diagnostics, page rollback, lease/cancellation fencing, read-versus-sync grants, foreign IDs, provider deletion, UIDVALIDITY replacement, removed folders, healthy account/folder progress and the actual CLI/MCP entry points. Provider fixtures retain their read-only operation assertions.

```sh
npx vitest run src/sync/quarantine.test.ts src/connectors/gmail/sync.test.ts src/connectors/outlook/sync.test.ts src/connectors/imap-sync.test.ts
npm run test:imap-dovecot
npm run test:cov
npm run lint
npm run typecheck
npm run build
npm run build:web
```

Local qualification on 2026-12-08 passed 811 tests with 9 explicit skips, plus all six pinned Dovecot TLS checks. Coverage passed the unchanged floors: 80.93% statements, 73.45% branches, 83.77% functions and 82.38% lines. The final focused security/quarantine/IMAP run passed 154 tests, including prevention of a rapid collector loop when an unresolved source folder disappears.

No live mailbox or deployed daemon was changed for this qualification. Release status and remaining scheduler acceptance are tracked in Beads.
