# Bounded provider retries

**Subsequent implementation:** [Guide 296](296-DR-GUID-account-failure-recovery.md) supplies the durable account failure policy and recovery controls described as remaining below. Historical validation counts in this guide refer to its original milestone; current acceptance status is in Beads.

Bead: `intent-mail-32o` (**in development**). This document describes the implemented HTTP retry boundary. It does not certify the durable multi-account scheduler; its remaining scope is tracked in Beads.

## Implemented contract

`fetchWithRetry` supplies an `AbortSignal` to its request thunk. A caller must pass that signal to its transport. An optional parent signal cancels in-flight dispatch and backoff. The default policy allows four retries, a 500 ms exponential base with full jitter, a 30-second maximum local backoff, and a 60-second elapsed dispatch/backoff budget. Configuration is validated before any provider request; retries are limited to ten and the elapsed budget to five minutes even under an override.

The elapsed budget covers response-header dispatch and retry waits. Callers still own bounded response-body consumption and whole-page deadlines. A late response from a thunk that ignored cancellation has its unread body cancelled. Native Graph fetch receives the signal directly.

`Retry-After` accepts delay-seconds and the HTTP date forms defined by [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.3). A server delay that exceeds the local wait ceiling or remaining elapsed budget raises `RetryDeferredError` with a numeric `retryAt`; the helper releases the response and worker instead of sleeping indefinitely or shortening the requested throttle. Unrepresentable numeric durations fail before another request. Malformed values use bounded jitter. Permission, disclosure, secret and durable OAuth-consent denials are never retried. Backoff/observer failures propagate without issuing another HTTP request.

On normal attempt exhaustion, the final response is returned to the caller. Graph retains a final read response's retry deadline in `GraphRequestError.retryAt`, so a scheduler can persist it. This field does not itself persist scheduling state.

Graph retries GET/HEAD reads and its read-only `translateExchangeIds` POST. Sends, moves, updates and deletes do not replay automatically after ambiguous network or 5xx failures. A definite 401 can still perform the existing single token refresh and reattempt. This does not prove exactly-once delivery or replace the durable outbox and reconciliation work in `intent-mail-56e`/`intent-mail-o2v`.

## Evidence

The focused tests cover 429/503, socket loss, bounded exhaustion, cancellation before dispatch/during backoff/in flight, unread response disposal, late responses, long and final-attempt throttle deadlines, invalid configuration, durable denials, observer failures and suppression of ambiguous Graph mutation replay. A real loopback HTTP server verifies a closed socket followed by a 503 and recovery, independent healthy traffic alongside long throttling, and closure of a hung fetch's actual socket after its deadline.

Run the focused qualification with:

```sh
npm exec vitest run src/connectors/shared/retry.test.ts src/connectors/shared/retry-http.test.ts src/connectors/outlook/client.test.ts src/connectors/outlook/sync.test.ts src/security/provider-policy.test.ts
```

Durable account leases, cross-process fencing, turn cancellation and synthetic process-kill recovery are implemented separately in [292](292-DR-GUID-sync-leases-and-fencing.md). [Guide 293](293-DR-GUID-fair-sync-queue-and-daemon.md) covers subsequent fair scheduling and coordinated daemon lifecycle; [guide 294](294-DR-GUID-failed-message-quarantine.md) covers failed-item quarantine/retry. [Guide 295](295-DR-GUID-gmail-throttle-deadlines.md) adds Gmail throttle extraction. Durable account failure backoff/classification remains required before `intent-mail-32o` can close. No scheduler guarantee follows from these HTTP tests alone.
