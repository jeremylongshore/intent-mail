# Sync admission, deadlines and recovery

**Subsequent implementation:** [Guide 296](296-DR-GUID-account-failure-recovery.md) supplies the durable account failure policy and recovery controls described as remaining below. Historical validation counts in this guide refer to its original milestone; current acceptance status is in Beads.

Bead `intent-mail-32o` remains **in development**. Schema v16 implements durable account ownership and a shared active-sync ceiling. [Schema v17 admission and daemon work](293-DR-GUID-fair-sync-queue-and-daemon.md) adds queueing and lifecycle coordination; [schema v18](294-DR-GUID-failed-message-quarantine.md) adds failed-item quarantine.

## Implemented boundary

Gmail `run`, Outlook `run`, IMAP account sync and the borrowed IMAP-session entry point acquire an account lease before fetching sync pages. All processes using the same SQLite archive share a maximum of three active sync leases. A duplicate account fails with `SYNC_IN_PROGRESS`. Since schema v17, native entry points queue fairly when capacity is occupied; the low-level nonwaiting lease API still fails with `SYNC_CAPACITY`. Admission failures are not successful empty syncs. Existing CLI, MCP, polling and push paths use these entry points.

Admission uses an immediate SQLite transaction. Each acquisition stores a random owner and increments a persistent epoch. Production leases expire after 30 seconds and renew every 10 seconds while a turn is active. Release matches both owner and epoch. An expired worker cannot renew its lease, release a replacement's lease, or replace its retry deadline. A crashed process needs no manual lock deletion: another process can acquire after expiry.

Folder cursor commits and the Graph/IMAP discovery-job transactions check ownership inside their write transaction. They also recheck after applying synchronous writes. Loss of ownership rolls back that page and leaves the last committed checkpoint available to its successor. These checks complement the existing cursor revisions; acquiring a lease does not bypass compare-and-swap validation. Trusted maintenance outside a sync context can operate only when no unexpired collector lease owns the account at its guard check.

An account turn has a default two-minute elapsed budget, configurable internally between one millisecond and five minutes. Parent cancellation or expiry aborts the worker and frees its admission slot. Async context carries the lease and signal into continuations, so a late provider response cannot advance a checkpoint after release. Graph fetch and the Gmail SDK transport receive the cancellation signal. IMAP closes its connection on cancellation, including during connection establishment, and checks again after secret resolution before opening a connection. Synchronous parsing remains subject to the JavaScript event loop; this is not CPU isolation.

When a failed operation supplies a structured future `retryAt`, release stores it in `sync_schedule.next_attempt_at`. Admission rejects attempts before that deadline even after a process/connection restart. No provider response body, message content or exception text is stored in the scheduling table. The HTTP policy and Graph replay restrictions are documented in [291](291-DR-GUID-bounded-provider-retries.md).

## Evidence

`src/sync/account-lease.test.ts` starts real child processes against the same private synthetic SQLite database. It verifies exclusive admission, the cross-process capacity limit, takeover after expiry, stale-owner fencing and cleanup, and cancellation of non-cooperating continuations. The crash test kills a child while a real write transaction is open, verifies rollback, waits for the recorded expiry, and commits from a replacement lease. Other checks persist a long throttle through a database restart while a healthy account progresses, and roll back a page when ownership expires during its synchronous writes.

The Gmail, Graph and IMAP qualification suites check duplicate admission, takeover during an awaited fetch, cancellation without advancing the affected page, and successful subsequent recovery. Gmail/Graph transport fixtures verify signal propagation; the IMAP test uses an actual synthetic TLS server and observes socket closure. These fixtures do not establish live-provider latency or deployment-wide reliability.

Local qualification on 2026-12-08 passed 785 tests with 9 explicitly skipped; coverage was 80.43% statements, 72.86% branches, 83.16% functions and 81.83% lines against unchanged floors. The separate pinned Dovecot suite passed all six tests with IDLE/CONDSTORE enabled and disabled. The final full-suite run used unchanged source without concurrent builds after an earlier CLI timeout during concurrent checks; no test deadline was relaxed.

```sh
npm exec vitest run src/sync/account-lease.test.ts src/connectors/gmail/sync.test.ts src/connectors/outlook/sync.test.ts src/connectors/imap-sync.test.ts src/storage/account-model.test.ts src/storage/account-migration-failure.test.ts
```

## Remaining scheduler scope

The active-turn ceiling covers one archive database, not separate databases or all application network activity. [Guide 293](293-DR-GUID-fair-sync-queue-and-daemon.md) documents subsequent fair admission, a separate IDLE budget, dynamic account registration and daemon shutdown coordination. [Guide 295](295-DR-GUID-gmail-throttle-deadlines.md) adds Gmail throttle extraction. Scheduler-level failure backoff/classification remains part of `intent-mail-32o`; [guide 294](294-DR-GUID-failed-message-quarantine.md) covers visible/retryable failed-item quarantine. Neither milestone completes the scheduler or constitutes a seven-day operational qualification.
