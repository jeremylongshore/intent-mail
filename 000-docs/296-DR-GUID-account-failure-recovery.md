# Durable account failure recovery

**Existing implementation:** schema v19 persists account failure state and recovery controls for Gmail, Microsoft Graph and IMAP. It completes the implementation portion of `intent-mail-32o`; Beads records final qualification and publication status. The separate operational soak, archive restore and release gates remain in their own Beads.

## Failure policy

One account turn records one failure count, including IMAP turns that commit healthy folders while reporting failed ones. Transient HTTP/server, socket and timeout failures receive exponential jitter: the first delay is 1–2 seconds, subsequent ceilings double, and the maximum delay is 150–300 seconds. A successful turn clears the count. The next eligible poll may occur later than this lower bound, according to the configured polling interval.

Provider `Retry-After` deadlines are retained separately from local backoff. Admission uses the later deadline and survives SQLite reopen or process restart. Account resume, credential renewal, message retry and stale worker cleanup cannot shorten the provider deadline. Schema v19 copies existing v18 admission deadlines into the provider deadline field when migrating.

Confirmed provider authentication/permission failures, missing secrets and invalid connection configuration block automatic provider access. The stored diagnostic is a fixed code, never a response body, password or exception string. Gmail's recognized HTTP 403 quota reasons retain their throttle classification. Unknown errors receive bounded backoff rather than an unbounded immediate loop.

Application grant denials, disclosure denials, invalid caller limits, stale ownership and parent shutdown cancellation do not suspend the account for other callers or erase its failure history. Account timeouts still receive backoff. Exact owner/epoch fencing applies to failure persistence and cleanup as well as cursor commits.

## Recovery and entry points

Gmail and Graph resolve their provider client factories inside the existing account lease and turn deadline. Admission therefore precedes token loading/refresh and API dispatch, including daemon polling, push wakeups and `mail_sync`. Validation of page/message limits precedes factory invocation. A blocked account does not repeatedly invoke its credential provider.

Recovery observes the account token revision, OAuth consent revision and IMAP profile revision. A changed revision makes a blocked account eligible again, subject to its provider deadline. An old request cannot suspend a new credential revision when it fails after replacement. Saving an IMAP profile increments its configuration revision. Replacing the contents of an external secret at the same reference requires explicit resume.

With a private access-token file configured, operators can run:

```sh
intentmail sync schedule ACCOUNT_ID
intentmail sync resume ACCOUNT_ID
intentmail sync failures ACCOUNT_ID
intentmail sync retry ACCOUNT_ID FAILURE_ID
```

`mail_sync_schedule` and `mail_sync_resume` expose the same scoped operations through MCP. Inspection requires read permission; resume requires read and sync. Unknown and unauthorized accounts are indistinguishable. Resume refuses to race an active account worker and does not fetch mail itself. Inspection reports ready/running/deferred/blocked, failure count/code and deadlines; internal credential revisions and lease owners remain private.

Account resume preserves all cursors and message quarantine. An explicit message retry clears a content-related account delay but cannot clear an authentication block or provider throttle. Gmail mailboxes with ready cursors and push enabled remain eligible for polling when an account failed, an operator requested resume, or a quarantined message has a queued retry. A new push notification is not required for recovery.

## Qualification evidence

The scheduler acceptance criteria map to these tests:

| Requirement | Evidence |
| --- | --- |
| 429, 5xx, socket loss, bounded retries and provider deadlines | `src/connectors/shared/retry.test.ts`, `src/connectors/gmail/retry.test.ts`, `src/sync/failure-policy.test.ts` |
| Revoked credentials and recovery before factory dispatch | `src/sync/failure-policy.test.ts`; real TLS login rejection and external-secret repair in `src/connectors/imap-sync.test.ts` |
| Process kill, one writer and stale cursor/cleanup fencing | Real subprocess cases in `src/sync/account-lease.test.ts` and `tests/helpers/sync-*-worker.ts` |
| Healthy account/folder progress | Mixed failure tests in `failure-policy.test.ts`, native Gmail alongside throttling in `gmail/retry.test.ts`, Graph quarantine isolation in `outlook/sync.test.ts`, healthy IMAP account/folders in `imap-sync.test.ts` |
| Inspectable, retryable quarantine without silent skips | `src/sync/quarantine.test.ts` and the three native adapter suites; transaction rollback and unchanged checkpoints are asserted |
| Scoped operator controls | Direct MCP/storage permission tests and real credential-file CLI subprocesses in `failure-policy.test.ts` and `quarantine.test.ts` |
| Daemon admission, fair queue and shutdown | `src/sync/account-lease.test.ts`, `src/sync/imap-daemon.test.ts`, native polling/push test in `gmail/sync.test.ts` |

All fixtures are synthetic. These checks qualify the scheduler for one archive database; they do not establish a seven-day live operation result, a completed server rollout, or market superiority. No live mailbox or deployed collector was changed for this qualification.

Local qualification on 2026-12-08 passed 837 tests with 9 explicit skips and all six pinned Dovecot TLS tests. Coverage passed unchanged floors at 81.23% statements, 74.30% branches, 84.12% functions and 82.71% lines. Lint passed with 20 existing warnings; type checking, server build and web build passed. The final full coverage run completed in 110 seconds without simultaneous builds. Earlier integration fixtures were updated to use explicit resume after injected failures and to exercise credential checks inside the real leased sync entry point. An analytics subprocess timing failure under competing builds did not recur in the isolated full run; no timeout or coverage threshold was weakened.

```sh
npm run test:cov
npm run test:imap-dovecot
npm run lint
npm run typecheck
npm run build
npm run build:web
```
