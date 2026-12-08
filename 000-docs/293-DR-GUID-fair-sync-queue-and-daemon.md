# Fair sync admission and daemon lifecycle

**Subsequent implementation:** [Guide 296](296-DR-GUID-account-failure-recovery.md) supplies the durable account failure policy and recovery controls described as remaining below. Historical validation counts in this guide refer to its original milestone; current acceptance status is in Beads.

Bead `intent-mail-32o` remains **in development**. Schema v17 adds fair admission for waiting account callers and a separate IMAP IDLE budget to the [account leases](292-DR-GUID-sync-leases-and-fencing.md). [Schema v18](294-DR-GUID-failed-message-quarantine.md) adds failed-item quarantine and explicit retry. Retry classification and durable account failure backoff are still required before the scheduler workstream is complete.

## Account admission

Native Gmail, Graph and IMAP sync entry points share a durable SQLite FIFO queue. A caller that cannot immediately obtain one of the three active sync leases renews its queue place while waiting. Available slots are reserved for the oldest eligible queue entries, so a new caller or a frequently syncing account cannot jump ahead merely by waking first. Duplicate callers for the same active or queued account receive `SYNC_IN_PROGRESS`; they do not create duplicate queue entries or fetch another page.

Queue positions use persistent increasing IDs, not wall-clock timestamps. A live waiter refreshes its expiry every 100–199 ms; a killed or stalled caller loses its position after ten seconds. Inactive accounts and accounts whose provider retry deadline lies in the future are ineligible. Authentication is checked again on each admission attempt. Cancellation, revoked access and queue timeout remove only the caller's own entry. No message content or credentials enter the queue.

The default queue-wait budget is two minutes, separate from the two-minute active-turn budget. Internal callers can set `maxQueueWaitMs` between one millisecond and five minutes. Expiry raises `SYNC_QUEUE_TIMEOUT`, without starting provider work. These are bounded admission guarantees for waiting callers, not a guarantee that arbitrary demand will complete within a fixed latency. The low-level nonwaiting lease API still returns a capacity error when no unreserved slot exists.

## IMAP IDLE budget

IDLE is an optional change notification optimization. A separate table permits at most three unexpired IDLE leases per archive database and one per account, across processes. These slots are separate from the three active sync leases. A collector without an IDLE slot continues polling every selected folder through the same fair account queue. It does not open a connection merely to discover that the IDLE budget is full.

IDLE ownership expires after 30 seconds and renews every ten seconds. A collector losing ownership receives cancellation; stale cleanup cannot release its replacement's slot. Connection establishment receives the cancellation signal. The IDLE window includes acquiring the read-only mailbox lock, and deadline/cancellation closes the connection even if mailbox selection or IDLE completion is stalled. A crash is recovered by normal socket teardown and lease expiry. These limits apply to one archive database; they do not describe all application traffic or separate databases.

## Daemon lifecycle

Gmail and Graph polling start concurrently, then use the shared account admission queue. A slow Gmail cycle no longer prevents Graph callers from entering the queue. Reentrancy guards prevent overlapping poll cycles and watch-renewal cycles.

Each poll tick refreshes registered IMAP profiles, starts newly registered active profiles and stops profiles that became inactive or disappeared. Collector failures are handled without leaving an unhandled rejected promise. Shutdown aborts queued/active sync turns, closes IMAP collectors, and awaits polling, collector cleanup and any already-running watch renewal. Restart is refused until shutdown finishes. OAuth setup and watch requests already in progress retain their existing transport deadlines and are awaited; this is not an assertion that every control request is immediately cancellable. Invalid timer intervals are rejected before startup.

## Evidence

The subprocess suite verifies FIFO order across processes, rejection of a hot account cutting ahead, cancellation and timeout cleanup, access revocation while queued, and recovery after killing a waiting process and allowing its real ten-second expiry to elapse. It also verifies the cross-process IDLE ceiling, lost-owner cancellation and stale cleanup protection. Existing crash/transaction-fencing tests remain in the same suite.

Daemon tests exercise concurrent Gmail/Graph progress, shutdown cancellation, dynamic IMAP registration/deactivation, overlapping renewal prevention and restart protection. Synthetic TLS IMAP tests prove that a collector continues receiving mail when all IDLE slots are occupied, and preserve the existing IDLE and polling latency checks.

Local qualification on 2026-12-08 passed 796 tests with 9 explicit skips, plus all six pinned Dovecot TLS checks. Coverage passed the unchanged floors at 80.75% statements, 73.09% branches, 83.43% functions and 82.17% lines. Fixtures use synthetic accounts only; no live mailbox or deployed daemon was changed.

```sh
npm exec vitest run src/sync/account-lease.test.ts src/sync/imap-daemon.test.ts src/connectors/imap-sync.test.ts src/connectors/imap-entrypoints.test.ts
```

Subsequent [schema v18 work](294-DR-GUID-failed-message-quarantine.md) implements inspectable/retryable failed-message quarantine. [Guide 295](295-DR-GUID-gmail-throttle-deadlines.md) adds Gmail throttle extraction; permanent-failure scheduling remains in Beads.
