/**
 * Shared HTTP retry utilities for connector clients.
 *
 * Provides exponential backoff with full jitter, honoring Retry-After
 * headers on 429/503 throttling responses. Used by the Outlook Graph
 * client and (selectively) the Gmail client where the underlying transport
 * does not auto-retry transient failures.
 *
 * Every source of nondeterminism (sleep, randomness, clock) is injectable so
 * the policy can be unit-tested without real timers or wall-clock reads.
 */

import { AccessDeniedError } from '../../security/access.js';
import { DisclosureDeniedError } from '../../security/content-policy.js';
import { SecretUnavailableError } from '../../security/secret-source.js';
import { ConsentError } from '../../security/oauth-consent.js';
import { SyncAdmissionError } from '../../sync/account-lease.js';

/**
 * Retry policy: how many attempts, backoff bounds, and which HTTP statuses
 * are considered transient/retryable.
 */
export interface RetryPolicy {
  /** Maximum number of *retries* after the initial attempt. */
  maxRetries: number;
  /** Base delay for exponential backoff, in milliseconds. */
  baseDelayMs: number;
  /** Upper bound on any single backoff delay, in milliseconds. */
  maxDelayMs: number;
  /** HTTP status codes that trigger a retry. */
  retryableStatuses: ReadonlySet<number>;
  /** Total dispatch/backoff budget; response consumption remains the caller's responsibility. */
  maxElapsedMs?: number;
}

/**
 * Default policy: 4 retries, 500ms base, 30s ceiling, retry on 429 + 5xx.
 */
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxRetries: 4,
  baseDelayMs: 500,
  maxDelayMs: 30_000,
  retryableStatuses: new Set([429, 500, 502, 503, 504]),
  maxElapsedMs: 60_000,
};

/**
 * Promise-based sleep.
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Parse a `Retry-After` header value into a delay in milliseconds.
 *
 * Per RFC 7231 the value is either a non-negative integer number of seconds
 * or an HTTP-date. Returns `undefined` when the header is absent or
 * unparseable so the caller can fall back to computed backoff.
 */
export function parseRetryAfter(
  value: string | null | undefined,
  nowMs: number = Date.now()
): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();

  // delta-seconds form
  if (/^\d+$/.test(trimmed)) {
    const milliseconds = Number(trimmed) * 1000;
    if (!Number.isSafeInteger(milliseconds)) throw new RangeError('Retry-After exceeds the supported duration');
    return milliseconds;
  }

  // Reject permissive Date.parse inputs such as "-1" and "1.5"; these are not HTTP dates.
  if (!/^(?:[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]+, \d{2}-[A-Za-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/.test(trimmed)) return undefined;
  // IMF-fixdate and the two obsolete HTTP-date forms (RFC 9110 sections 5.6.7/10.2.3).
  const obsolete = trimmed.match(/^([A-Za-z]+, \d{2}-[A-Za-z]{3}-)(\d{2})( .+)$/);
  const year = new Date(nowMs).getUTCFullYear();
  const dated = obsolete ? `${obsolete[1]}${Math.floor((year + 50 - Number(obsolete[2])) / 100) * 100 + Number(obsolete[2])}${obsolete[3]}` : trimmed;
  const dateMs = Date.parse(dated.endsWith(' GMT') ? dated : `${dated} GMT`);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }

  return undefined;
}

/**
 * Exponential backoff with full jitter (AWS "Exponential Backoff And Jitter").
 *
 * The delay for a given 0-based attempt is a uniform random value in
 * `[0, min(maxDelayMs, baseDelayMs * 2^attempt)]`. Full jitter avoids
 * thundering-herd retry storms.
 */
export function backoffDelay(
  attempt: number,
  policy: RetryPolicy,
  random: () => number = Math.random
): number {
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** attempt);
  return Math.floor(random() * ceiling);
}

/**
 * Injectable hooks for observability + testability.
 */
export interface RetryHooks {
  /** Cancels in-flight dispatch and backoff; the thunk must pass its supplied signal to fetch. */
  signal?: AbortSignal;
  /** Invoked before each scheduled retry sleep. */
  onRetry?: (info: {
    attempt: number;
    delayMs: number;
    status?: number;
    error?: unknown;
  }) => void;
  /** Override the sleep implementation (tests pass a no-op). */
  sleepFn?: (ms: number) => Promise<void>;
  /** Override the RNG used for jitter. */
  random?: () => number;
  /** Override the clock used for Retry-After date math. */
  now?: () => number;
}

/** A scheduler should persist retryAt and release the worker rather than shorten provider throttling. */
export class RetryDeferredError extends Error {
  readonly code = 'HTTP_RETRY_DEFERRED';
  constructor(readonly status: number, readonly retryAt: number) {
    super('Provider retry is deferred beyond this worker budget');
  }
}

function permanent(error: unknown): boolean {
  return error instanceof AccessDeniedError || error instanceof DisclosureDeniedError || error instanceof SecretUnavailableError || error instanceof SyncAdmissionError ||
    (error instanceof ConsentError && error.code !== 'OAUTH_REFRESH_BUSY') ||
    (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name));
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    promise.then(value => { signal.removeEventListener('abort', abort); resolve(value); },
      error => { signal.removeEventListener('abort', abort); reject(error); });
    if (signal.aborted) abort();
  });
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const aborted = () => { clearTimeout(timer); signal.removeEventListener('abort', aborted); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', aborted); resolve(); }, ms);
    signal.addEventListener('abort', aborted, { once: true });
  });
}

/**
 * Execute an HTTP request thunk with retry on transient failures.
 *
 * Retries on:
 *   - retryable HTTP status codes (429 / 5xx) — honoring `Retry-After`
 *   - thrown network errors (the fetch promise rejecting)
 *
 * Returns the final `Response` once retries are exhausted; the caller is
 * responsible for inspecting `response.ok`. A persistent network error after
 * the last attempt is re-thrown.
 */
export async function fetchWithRetry(
  doFetch: (signal: AbortSignal) => Promise<Response>,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
  hooks: RetryHooks = {}
): Promise<Response> {
  const random = hooks.random ?? Math.random;
  const now = hooks.now ?? Date.now;
  const budget = policy.maxElapsedMs ?? 60_000;
  if (!Number.isSafeInteger(policy.maxRetries) || policy.maxRetries < 0 || policy.maxRetries > 10 ||
      !Number.isSafeInteger(policy.baseDelayMs) || policy.baseDelayMs < 0 ||
      !Number.isSafeInteger(policy.maxDelayMs) || policy.maxDelayMs < policy.baseDelayMs || policy.maxDelayMs > 2_147_483_647 ||
      !Number.isSafeInteger(budget) || budget < 1 || budget > 300_000) throw new RangeError('Invalid bounded retry policy');
  const controller = new AbortController(); const { signal } = controller;
  const cancelled = () => controller.abort(hooks.signal?.reason);
  hooks.signal?.addEventListener('abort', cancelled, { once: true });
  if (hooks.signal?.aborted) cancelled();
  const timeout = () => controller.abort(new DOMException('Provider retry budget exhausted', 'TimeoutError'));
  const timer = setTimeout(timeout, budget);
  const started = now();
  try {
    for (let attempt = 0; attempt <= policy.maxRetries; attempt++) {
      signal.throwIfAborted();
      if (now() - started >= budget) { timeout(); signal.throwIfAborted(); }
      let response: Response | undefined; let failure: unknown;
      try {
        const dispatched = doFetch(signal);
        // A non-cooperating thunk may settle after cancellation; release any unread body.
        void dispatched.then(value => { if (signal.aborted) void value.body?.cancel().catch(() => undefined); }, () => undefined);
        response = await abortable(dispatched, signal);
        if (now() - started >= budget) {
          void response.body?.cancel().catch(() => undefined); timeout();
        }
        signal.throwIfAborted();
      } catch (error) {
        signal.throwIfAborted();
        if (permanent(error) || attempt === policy.maxRetries) throw error;
        failure = error;
      }
      if (response && (response.ok || !policy.retryableStatuses.has(response.status) || attempt === policy.maxRetries)) return response;
      // Everything below is outside the dispatch catch: a hook/backoff failure never causes another HTTP request.
      const status = response?.status;
      let retryAfter: number | undefined;
      if (response) {
        try { retryAfter = parseRetryAfter(response.headers.get('retry-after'), now()); }
        finally { await abortable(response.body?.cancel().catch(() => undefined) ?? Promise.resolve(), signal); }
      }
      const delayMs = retryAfter ?? backoffDelay(attempt, policy, random);
      if (delayMs > policy.maxDelayMs || now() - started + delayMs >= budget) {
        if (response) throw new RetryDeferredError(response.status, Math.min(Number.MAX_SAFE_INTEGER, now() + delayMs));
        timeout(); signal.throwIfAborted();
      }
      hooks.onRetry?.({ attempt, delayMs, ...(status === undefined ? { error: failure } : { status }) });
      signal.throwIfAborted();
      if (hooks.sleepFn) await abortable(hooks.sleepFn(delayMs), signal);
      else await wait(delayMs, signal);
    }
    throw new Error('Provider retry budget exhausted');
  } finally {
    clearTimeout(timer); hooks.signal?.removeEventListener('abort', cancelled);
  }
}
