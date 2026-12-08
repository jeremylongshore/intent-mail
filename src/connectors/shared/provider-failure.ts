export interface ProviderFailure extends Error {
  status?: number; code?: string | number;
  response?: { status?: number; headers?: unknown; data?: { error?: { errors?: Array<{ reason?: string }> } } };
  error?: unknown; cause?: unknown;
}
export function httpFailureStatus(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined;
  const e = error as ProviderFailure;
  return e.response?.status ?? e.status ?? (typeof e.code === 'number' ? e.code : undefined);
}
/** Google distinguishes rate limits from permission failures within HTTP 403. */
export function isGmailThrottle(error: unknown): boolean {
  const status = httpFailureStatus(error);
  if (status === 429) return true;
  const reasons = (error as ProviderFailure | undefined)?.response?.data?.error?.errors;
  return status === 403 && Array.isArray(reasons) && reasons.length > 0 &&
    reasons.every(reason => ['rateLimitExceeded', 'userRateLimitExceeded'].includes(reason?.reason ?? ''));
}
