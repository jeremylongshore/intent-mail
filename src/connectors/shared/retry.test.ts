/**
 * Tests for the shared connector retry utilities.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  parseRetryAfter,
  backoffDelay,
  fetchWithRetry,
  DEFAULT_RETRY_POLICY,
  RetryPolicy,
  RetryDeferredError,
} from './retry.js';
import { AccessDeniedError } from '../../security/access.js';
import { DisclosureDeniedError } from '../../security/content-policy.js';
import { SecretUnavailableError } from '../../security/secret-source.js';
import { ConsentError } from '../../security/oauth-consent.js';
import { SyncAdmissionError } from '../../sync/account-lease.js';

/** Build a minimal Response-like object for the retry loop. */
function makeResponse(
  status: number,
  opts: { ok?: boolean; retryAfter?: string; body?: string } = {}
): Response {
  const headers = new Headers();
  if (opts.retryAfter !== undefined) headers.set('retry-after', opts.retryAfter);
  return {
    status,
    ok: opts.ok ?? (status >= 200 && status < 300),
    headers,
    text: async () => opts.body ?? '',
  } as unknown as Response;
}

const NO_SLEEP = { sleepFn: async () => {}, random: () => 0, now: () => 0 };

describe('parseRetryAfter', () => {
  it('parses delta-seconds form', () => {
    expect(parseRetryAfter('5')).toBe(5000);
    expect(parseRetryAfter('0')).toBe(0);
  });

  it('parses HTTP-date form relative to now', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    const future = 'Thu, 01 Jan 2026 00:00:30 GMT';
    expect(parseRetryAfter(future, now)).toBe(30_000);
  });

  it('clamps past dates to zero', () => {
    const now = Date.parse('2026-01-01T00:01:00Z');
    const past = 'Thu, 01 Jan 2026 00:00:00 GMT';
    expect(parseRetryAfter(past, now)).toBe(0);
  });

  it('returns undefined for missing or unparseable values', () => {
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter(undefined)).toBeUndefined();
    expect(parseRetryAfter('soon')).toBeUndefined();
    expect(parseRetryAfter('-1')).toBeUndefined();
    expect(parseRetryAfter('1.5')).toBeUndefined();
    expect(parseRetryAfter('2026-01-01')).toBeUndefined();
  });
  it('accepts obsolete HTTP dates in GMT and refuses durations that overflow timer arithmetic', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(parseRetryAfter('Thursday, 01-Jan-26 00:00:30 GMT', now)).toBe(30000);
    expect(parseRetryAfter('Thu Jan  1 00:00:30 2026', now)).toBe(30000);
    expect(parseRetryAfter('Tuesday, 01-Jan-69 00:00:00 GMT', now)).toBe(Date.parse('2069-01-01T00:00:00Z') - now);
    expect(parseRetryAfter('Thursday, 01-Jan-99 00:00:00 GMT', now)).toBe(0);
    expect(() => parseRetryAfter('9'.repeat(400))).toThrow(RangeError);
  });
});

describe('backoffDelay', () => {
  const policy: RetryPolicy = {
    maxRetries: 5,
    baseDelayMs: 100,
    maxDelayMs: 1000,
    retryableStatuses: new Set([429]),
  };

  it('grows exponentially with full jitter (random=1 hits the ceiling)', () => {
    expect(backoffDelay(0, policy, () => 1)).toBe(100);
    expect(backoffDelay(1, policy, () => 1)).toBe(200);
    expect(backoffDelay(2, policy, () => 1)).toBe(400);
  });

  it('clamps to maxDelayMs', () => {
    expect(backoffDelay(10, policy, () => 1)).toBe(1000);
  });

  it('floors at zero with random=0', () => {
    expect(backoffDelay(3, policy, () => 0)).toBe(0);
  });
});

describe('fetchWithRetry', () => {
  it('returns immediately on a 2xx', async () => {
    const doFetch = vi.fn(async () => makeResponse(200));
    const res = await fetchWithRetry(doFetch, DEFAULT_RETRY_POLICY, NO_SLEEP);
    expect(res.status).toBe(200);
    expect(doFetch).toHaveBeenCalledTimes(1);
  });

  it('does not retry a non-retryable 4xx', async () => {
    const doFetch = vi.fn(async () => makeResponse(404, { ok: false }));
    const res = await fetchWithRetry(doFetch, DEFAULT_RETRY_POLICY, NO_SLEEP);
    expect(res.status).toBe(404);
    expect(doFetch).toHaveBeenCalledTimes(1);
  });

  it('retries a 429 then succeeds', async () => {
    const responses = [makeResponse(429, { ok: false }), makeResponse(200)];
    const doFetch = vi.fn(async () => responses.shift()!);
    const res = await fetchWithRetry(doFetch, DEFAULT_RETRY_POLICY, NO_SLEEP);
    expect(res.status).toBe(200);
    expect(doFetch).toHaveBeenCalledTimes(2);
  });

  it('honors Retry-After on a 429', async () => {
    const onRetry = vi.fn();
    const responses = [makeResponse(429, { ok: false, retryAfter: '7' }), makeResponse(200)];
    const doFetch = vi.fn(async () => responses.shift()!);
    await fetchWithRetry(doFetch, DEFAULT_RETRY_POLICY, { ...NO_SLEEP, onRetry });
    expect(onRetry).toHaveBeenCalledWith(
      expect.objectContaining({ delayMs: 7000, status: 429, attempt: 0 })
    );
  });

  it('returns the last retryable response when retries are exhausted', async () => {
    const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, maxRetries: 2 };
    const doFetch = vi.fn(async () => makeResponse(503, { ok: false }));
    const res = await fetchWithRetry(doFetch, policy, NO_SLEEP);
    expect(res.status).toBe(503);
    expect(doFetch).toHaveBeenCalledTimes(3); // initial + 2 retries
  });

  it('retries thrown network errors then rethrows after the last attempt', async () => {
    const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, maxRetries: 1 };
    const doFetch = vi.fn(async () => {
      throw new Error('ECONNRESET');
    });
    await expect(fetchWithRetry(doFetch, policy, NO_SLEEP)).rejects.toThrow('ECONNRESET');
    expect(doFetch).toHaveBeenCalledTimes(2);
  });

  it('recovers when a network error is followed by success', async () => {
    let calls = 0;
    const doFetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error('transient');
      return makeResponse(200);
    });
    const res = await fetchWithRetry(doFetch, DEFAULT_RETRY_POLICY, NO_SLEEP);
    expect(res.status).toBe(200);
    expect(doFetch).toHaveBeenCalledTimes(2);
  });

  it('releases a long throttle response and defers without shortening Retry-After or occupying a sleeping worker', async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), { status: 429, headers: { 'retry-after': '3600' } });
    const doFetch = vi.fn(async () => response); const sleepFn = vi.fn(async () => {});
    await expect(fetchWithRetry(doFetch, DEFAULT_RETRY_POLICY, { ...NO_SLEEP, now: () => 1000, sleepFn }))
      .rejects.toMatchObject({ code: 'HTTP_RETRY_DEFERRED', status: 429, retryAt: 3601000 });
    expect(doFetch).toHaveBeenCalledTimes(1); expect(sleepFn).not.toHaveBeenCalled(); expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('defers a short server throttle when it exceeds the remaining total budget', async () => {
    let now = 0; const doFetch = vi.fn(async () => { now = 900; return makeResponse(503, { retryAfter: '1' }); });
    await expect(fetchWithRetry(doFetch, { ...DEFAULT_RETRY_POLICY, maxElapsedMs: 1000 }, { ...NO_SLEEP, now: () => now }))
      .rejects.toBeInstanceOf(RetryDeferredError);
    expect(doFetch).toHaveBeenCalledTimes(1);
  });

  it('cancels backoff immediately without issuing a second provider request', async () => {
    const controller = new AbortController();
    const doFetch = vi.fn(async () => makeResponse(503, { retryAfter: '20' }));
    const task = fetchWithRetry(doFetch, DEFAULT_RETRY_POLICY, { signal: controller.signal,
      onRetry: () => { setTimeout(() => controller.abort(), 5); } });
    await expect(task).rejects.toMatchObject({ name: 'AbortError' }); expect(doFetch).toHaveBeenCalledTimes(1);
  });

  it('does not dispatch after cancellation, including a cancellation from the retry observer', async () => {
    const controller = new AbortController(); controller.abort(); const doFetch = vi.fn(async () => makeResponse(200));
    await expect(fetchWithRetry(doFetch, DEFAULT_RETRY_POLICY, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(doFetch).not.toHaveBeenCalled();
    const second = new AbortController(); const sleepFn = vi.fn(async () => {});
    await expect(fetchWithRetry(async () => makeResponse(503), DEFAULT_RETRY_POLICY, {
      signal: second.signal, sleepFn, onRetry: () => second.abort() })).rejects.toMatchObject({ name: 'AbortError' });
    expect(sleepFn).not.toHaveBeenCalled();
  });

  it('bounds a hung dispatch and passes an aborted signal to its transport', async () => {
    let signal: AbortSignal | undefined;
    const request = vi.fn((value: AbortSignal) => { signal = value; return new Promise<Response>(() => {}); });
    await expect(fetchWithRetry(request, { ...DEFAULT_RETRY_POLICY, maxElapsedMs: 10 })).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(signal?.aborted).toBe(true); expect(request).toHaveBeenCalledTimes(1);
  });

  it('cancels a late response body from a transport that ignored cancellation', async () => {
    let finish!: (value: Response) => void; const cancel = vi.fn();
    const result = fetchWithRetry(() => new Promise<Response>(resolve => { finish = resolve; }), { ...DEFAULT_RETRY_POLICY, maxElapsedMs: 10 });
    await expect(result).rejects.toMatchObject({ name: 'TimeoutError' });
    finish(new Response(new ReadableStream({ cancel })));
    await Promise.resolve(); expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each([new AccessDeniedError(), new DisclosureDeniedError(), new SecretUnavailableError(),
    new ConsentError('OAUTH_REAUTHORIZE_REQUIRED'), new ConsentError('OAUTH_CONSENT_DENIED'), new SyncAdmissionError('SYNC_LEASE_LOST')])('never retries a durable permission, lease or secret denial (%s)', async error => {
    const request = vi.fn(async () => { throw error; });
    await expect(fetchWithRetry(request, DEFAULT_RETRY_POLICY, NO_SLEEP)).rejects.toBe(error);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('does not reinterpret backoff or observer failures as network errors', async () => {
    const failure = new Error('backoff unavailable'); const request = vi.fn(async () => makeResponse(503));
    await expect(fetchWithRetry(request, DEFAULT_RETRY_POLICY, { ...NO_SLEEP, sleepFn: async () => { throw failure; } })).rejects.toBe(failure);
    expect(request).toHaveBeenCalledTimes(1); request.mockClear();
    await expect(fetchWithRetry(request, DEFAULT_RETRY_POLICY, { ...NO_SLEEP, onRetry: () => { throw failure; } })).rejects.toBe(failure);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid or unbounded configuration before dispatch', async () => {
    const request = vi.fn(async () => makeResponse(200));
    for (const config of [{ maxRetries: Infinity }, { maxRetries: 1.5 }, { maxDelayMs: 2 ** 32 }, { maxElapsedMs: 0 }]) {
      await expect(fetchWithRetry(request, { ...DEFAULT_RETRY_POLICY, ...config })).rejects.toThrow(RangeError);
    }
    expect(request).not.toHaveBeenCalled();
  });
});
