import { parseRetryAfter, RetryDeferredError } from '../shared/retry.js';

interface GmailFailure extends Error {
  status?: number; code?: string | number;
  response?: { status?: number; headers?: unknown; data?: { error?: { errors?: Array<{ reason?: string }> } } };
  error?: unknown; cause?: unknown;
}
const networkCodes = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']);
export function gmailFailureStatus(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined;
  const e = error as GmailFailure;
  return e.response?.status ?? e.status ?? (typeof e.code === 'number' ? e.code : undefined);
}
/** Google distinguishes rate limits from permission failures within HTTP 403. */
export function isGmailThrottle(error: unknown): boolean {
  const status = gmailFailureStatus(error);
  if (status === 429) return true;
  const reasons = (error as GmailFailure | undefined)?.response?.data?.error?.errors;
  return status === 403 && Array.isArray(reasons) && reasons.length > 0 &&
    reasons.every(reason => ['rateLimitExceeded', 'userRateLimitExceeded'].includes(reason?.reason ?? ''));
}
function retryHeader(error: unknown): string | undefined {
  const headers = (error as GmailFailure | undefined)?.response?.headers;
  if (!headers || typeof headers !== 'object') return undefined;
  if ('get' in headers && typeof headers.get === 'function') return headers.get('retry-after') ?? undefined;
  const key = Object.keys(headers).find(k => k.toLowerCase() === 'retry-after');
  const value = key && (headers as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : undefined;
}
function networkFailure(error: unknown, depth = 0): boolean {
  if (!(error instanceof Error) || depth > 3) return false;
  const e = error as GmailFailure;
  return (typeof e.code === 'string' && networkCodes.has(e.code)) || networkFailure(e.error ?? e.cause, depth + 1);
}
function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    work.then(value => { signal.removeEventListener('abort', abort); resolve(value); }, error => { signal.removeEventListener('abort', abort); reject(error); });
    if (signal.aborted) abort();
  });
}
function delay(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}
export interface GmailRetryOptions {
  method: string; signal?: AbortSignal; maxRetries?: number; maxElapsedMs?: number;
  /** Existing transport observers may revoke access; they cannot shorten the required delay. */
  onRetry?: (error: unknown, delayMs: number) => Promise<void>;
}

/** Gaxios performs no retries inside dispatch: this budget includes response parsing and backoff. */
export async function boundedGmailRequest<T>(dispatch: (signal: AbortSignal) => Promise<T>, check: () => void, options: GmailRetryOptions): Promise<T> {
  const retries = options.maxRetries ?? 4; const budget = options.maxElapsedMs ?? 60000;
  if (!Number.isSafeInteger(retries) || retries < 0 || retries > 4 || !Number.isSafeInteger(budget) || budget < 1 || budget > 60000) throw new RangeError('Invalid Gmail retry budget');
  const canRetry = ['GET', 'HEAD'].includes(options.method.toUpperCase());
  const controller = new AbortController(); const signal = controller.signal;
  const abort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  const started = Date.now();
  const timeout = () => controller.abort(new DOMException('Gmail request budget exhausted', 'TimeoutError'));
  const timer = setTimeout(timeout, budget);
  const guard = () => { if (Date.now() - started >= budget) timeout(); signal.throwIfAborted(); check(); };
  try {
    for (let attempt = 0; ; attempt++) {
      guard();
      let failure: unknown;
      try { const result = await raceAbort(dispatch(signal), signal); guard(); return result; }
      catch (error) { signal.throwIfAborted(); failure = error; }
      const status = gmailFailureStatus(failure);
      const transient = isGmailThrottle(failure) || (status !== undefined && status >= 500 && status <= 599);
      // Preserve Retry-After even on the final response; the scheduler must not start early.
      const retryAfter = transient ? parseRetryAfter(retryHeader(failure)) : undefined;
      const due = retryAfter === undefined ? undefined : Date.now() + retryAfter;
      if (canRetry && due !== undefined && (attempt >= retries || retryAfter! > 30000 || due - started >= budget)) {
        throw new RetryDeferredError(status!, Math.min(Number.MAX_SAFE_INTEGER, due));
      }
      if (!canRetry || attempt >= retries || (!transient && (status !== undefined || !networkFailure(failure)))) throw failure;
      guard();
      // Gmail's guidance starts retries at one second; jitter grows up to the 30s ceiling.
      const ceiling = Math.min(30000, 1000 * 2 ** attempt);
      const waitMs = Math.max(1000, retryAfter ?? 1000 + Math.floor(Math.random() * (ceiling - 1000)));
      if (Date.now() - started + waitMs >= budget) { timeout(); signal.throwIfAborted(); }
      const until = Date.now() + waitMs;
      // An observer failure escapes directly and never triggers another request.
      if (options.onRetry) await raceAbort(options.onRetry(failure, waitMs), signal);
      guard();
      await delay(Math.max(0, until - Date.now()), signal);
    }
  } finally {
    clearTimeout(timer); options.signal?.removeEventListener('abort', abort);
    controller.abort(); // Fence any non-cooperating transport that outlived this call.
  }
}
