/**
 * Typed client for the local IntentMail web API (src/web/server).
 *
 * The browser talks to the API only — never to better-sqlite3 / connectors /
 * AI providers directly. The API base defaults to same-origin `/api` (the
 * vite dev server proxies it) or VITE_API_BASE.
 */

import type { Digest, ActionResult, DigestAction } from '../types.js';
import type { ArchiveSearchPage } from '../../search/archive-search.js';
import type { mailPreview } from '../../security/mail-preview.js';

const API_BASE =
  (typeof import.meta !== 'undefined' && (import.meta as { env?: Record<string, string> }).env?.VITE_API_BASE) ||
  '';

let accessToken = '';
export function setAccessToken(token: string): void { accessToken = token; }

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}/api${path}`, {
    ...init,
    credentials: 'omit',
    cache: 'no-store',
    headers: { ...init?.headers, 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    let message = `API ${res.status}`;
    try {
      const body = (await res.json()) as { error?: string };
      if (body.error) message = body.error;
    } catch {
      /* ignore */
    }
    throw new Error(message);
  }
  return (await res.json()) as T;
}

export interface DigestParams {
  accountId?: number;
  limit?: number;
  unreadOnly?: boolean;
  sinceHours?: number;
  useCache?: boolean;
}

export const api = {
  preview(accountId: number, emailId: number): Promise<ReturnType<typeof mailPreview>> {
    return request(`/preview?${new URLSearchParams({ accountId: String(accountId), emailId: String(emailId) })}`);
  },
  health(): Promise<{ ok: boolean; capabilities: string[] }> {
    return request('/health');
  },

  accounts(): Promise<{ accounts: Array<{ id: number; email: string; provider: string }> }> {
    return request('/accounts');
  },

  folders(accountId: number): Promise<{ folders: Array<{ id: string; name: string; role: string | null }> }> {
    return request(`/folders?${new URLSearchParams({ accountId: String(accountId) })}`);
  },

  messages(accountId: number, query = '', cursor?: string, folder?: string): Promise<ArchiveSearchPage> {
    const params = cursor ? { accountId: String(accountId), cursor }
      : { accountId: String(accountId), query, ...(folder ? { folder } : {}) };
    return request(`/messages?${new URLSearchParams(params)}`);
  },

  digest(params: DigestParams = {}): Promise<Digest> {
    const q = new URLSearchParams();
    if (params.accountId != null) q.set('accountId', String(params.accountId));
    if (params.limit != null) q.set('limit', String(params.limit));
    if (params.unreadOnly) q.set('unreadOnly', 'true');
    if (params.sinceHours != null) q.set('sinceHours', String(params.sinceHours));
    if (params.useCache === false) q.set('useCache', 'false');
    const qs = q.toString();
    return request(`/digest${qs ? `?${qs}` : ''}`);
  },

  action(emailId: number, op: DigestAction, extra: Record<string, unknown> = {}): Promise<ActionResult> {
    return request('/action', {
      method: 'POST',
      body: JSON.stringify({ emailId, op, ...extra }),
    });
  },

  draft<T = unknown>(body: Record<string, unknown>): Promise<T> {
    return request('/draft', { method: 'POST', body: JSON.stringify(body) });
  },
};
