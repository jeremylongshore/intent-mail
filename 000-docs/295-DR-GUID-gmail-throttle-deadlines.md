# Gmail throttle deadlines and bounded transport retries

**Subsequent implementation:** [Guide 296](296-DR-GUID-account-failure-recovery.md) supplies the durable account failure policy and recovery controls described as remaining below. Historical validation counts in this guide refer to its original milestone; current acceptance status is in Beads.

**Existing implementation:** Gmail requests now use an owned retry boundary around the actual SDK transport, with nested Gaxios retries disabled. **In development:** Bead `intent-mail-32o` still requires durable account failure backoff and permanent-failure recovery. A request retry budget does not complete that scheduler workstream.

## Transport contract

GET and HEAD requests allow at most four retries within a 60-second elapsed budget covering dispatch, SDK response parsing and backoff. Retry waits begin at one second and add bounded exponential jitter. A constructor option can lower the attempt count or elapsed budget; it cannot increase the four-retry/60-second ceiling. No process-wide `google.options` mutation is needed. Parent cancellation and account lease loss prevent subsequent dispatch; permission, consent and archive-key checks run again before each attempt.

The Gmail boundary retries HTTP 429, 5xx responses and recognized socket/DNS failures. For HTTP 403, only the documented `rateLimitExceeded` and `userRateLimitExceeded` reasons qualify. Domain policy, daily quota and unknown permission failures do not automatically replay. This follows [Google's error guidance](https://developers.google.com/workspace/gmail/api/guides/handle-errors), reviewed 2026-12-08. No error-body text enters scheduling state.

`Retry-After` supports delay-seconds and HTTP dates through the shared parser. A delay beyond the local wait ceiling or remaining request budget raises `RetryDeferredError` with its absolute `retryAt`, freeing the account worker. The last failed read response also retains its throttle deadline when no retries remain. The existing durable account lease stores this deadline in `sync_schedule.next_attempt_at`, and future admission checks it before provider reads, including after reopening SQLite. An operator or polling loop cannot silently shorten that deadline by calling sync again.

POST, PATCH, DELETE and other mutations do not automatically replay after ambiguous transient failures, even when a caller supplies permissive SDK retry options. The SDK's existing definite-401 token-refresh behavior remains separate; these guarantees do not claim exactly-once sending or replace the outbox workstream.

A non-cooperating async transport or retry observer is fenced by cancellation and elapsed-time checks. Retry-observer errors propagate directly. An observer cannot shorten the required wait. Gmail API methods in this client consume JSON responses; this is not a generic streaming-response lifecycle contract.

## Evidence

`src/connectors/gmail/retry.test.ts` uses the real Gaxios transport, including its default response parser with a synthetic fetch implementation. Other cases replace only the network adapter and provide consumed Response bodies as Gaxios v7 expects. Tests cover exact throttle timing, long/final-attempt/date deadlines, restart persistence, a healthy native account sync alongside throttling, socket resets, attempt ceilings, exponential jitter, 403 reason classification, mutation replay prevention, cancellation, hung requests and observer errors.

The existing security suites verify revocation and archive-key removal during retry backoff. Cursor tests explicitly disable transport retries so each injected terminal provider failure independently exercises checkpoint and quarantine behavior; the transport suite verifies the production default policy.

```sh
npx vitest run src/connectors/gmail/retry.test.ts src/connectors/gmail/sync.test.ts src/security/provider-policy.test.ts src/security/runtime-check.test.ts
npm run test:cov
npm run lint
npm run typecheck
npm run build
npm run build:web
```

Local qualification on 2026-12-08 passed 819 tests with 9 explicit skips. Coverage passed unchanged floors at 81.02% statements, 73.67% branches, 83.92% functions and 82.47% lines. The focused transport, Gmail sync and security run passed 37 tests.

All fixtures are synthetic. No live Gmail mailbox or deployed collector was changed. Remaining scheduler acceptance, including failures during provider-client creation and permanent credential recovery, stays open in Beads.
