/**
 * Outlook Graph API Client
 *
 * Microsoft Graph API client for email operations.
 */

import { OutlookOAuth } from './oauth.js';
import type { ReadableStreamReadResult } from 'node:stream/web';
import { guardProviderRequest } from '../../security/provider-policy.js';
import { OAuthTokens } from '../../types/account.js';
import {
  fetchWithRetry,
  RetryPolicy,
  DEFAULT_RETRY_POLICY,
  parseRetryAfter,
} from '../shared/retry.js';
import { currentSyncSignal } from '../../sync/account-lease.js';
import { BlobError, MAX_ARCHIVE_BYTES } from '../../storage/blob-store.js';
import { guardGraphMessageIdentity } from '../../storage/services/graph-identity.js';
import { hasAccessContext, requireAccount } from '../../security/access.js';
import { diagnosticError } from '../../security/diagnostics.js';

/**
 * Graph API base URL
 */
const GRAPH_API_BASE = 'https://graph.microsoft.com/v1.0';

/**
 * Fields requested on every message read. Centralized so list/get/delta stay
 * in sync with the GraphMessage interface.
 */
const MESSAGE_SELECT_FIELDS =
  'id,conversationId,subject,bodyPreview,body,from,toRecipients,ccRecipients,bccRecipients,receivedDateTime,sentDateTime,hasAttachments,isRead,isDraft,flag,importance,categories,internetMessageId,conversationIndex,parentFolderId,createdDateTime';

export class GraphRequestError extends Error {
  readonly code = 'GRAPH_REQUEST_FAILED';
  constructor(readonly status: number, readonly graphCode?: string, readonly retryAt?: number) { super(`Graph request failed (${status})`); }
}
export class GraphLinkError extends Error {
  readonly code = 'GRAPH_CONTINUATION_INVALID';
  constructor() { super('Graph continuation does not match its collection'); }
}
function collectionKey(path: string): string {
  const parts = path.split('/').filter(Boolean).flatMap(part => {
    const keyed = part.match(/^(mailfolders|messages)\('((?:[^']|'')*)'\)$/i);
    return keyed ? [keyed[1].toLowerCase(), decodeURIComponent(keyed[2]).replaceAll("''", "'")]
      : [decodeURIComponent(part)];
  });
  // Resource names are case-insensitive; opaque item IDs (index 3) are not.
  for (const index of [0, 1, 2, 4, 5]) if (parts[index]) parts[index] = parts[index].toLowerCase();
  return JSON.stringify(parts);
}
/** Validate without rewriting opaque tokens; apply even to trusted internal calls. */
export function validateGraphLink(link: string, collectionPath?: string): string {
  let url: URL;
  try { url = new URL(link); } catch { throw new GraphLinkError(); }
  if (url.origin !== 'https://graph.microsoft.com' || url.username || url.password || url.hash ||
      !/^\/v1\.0\/me(?:\/|$)/i.test(url.pathname)) throw new GraphLinkError();
  try { if (collectionPath && collectionKey(url.pathname) !== collectionKey(collectionPath)) throw new GraphLinkError(); }
  catch { throw new GraphLinkError(); }
  return link;
}
export function graphDeltaUrl(folderId: string): string {
  return `${GRAPH_API_BASE}/me/mailFolders/${encodeURIComponent(folderId)}/messages/delta?$select=id&$top=100`;
}
export function graphFolderUrl(parentId: string | null): string {
  const path = parentId === null ? '/me/mailFolders' : `/me/mailFolders/${encodeURIComponent(parentId)}/childFolders`;
  return `${GRAPH_API_BASE}${path}?includeHiddenFolders=true&$top=100&$select=id,displayName,parentFolderId,childFolderCount,isHidden,unreadItemCount,totalItemCount`;
}

/**
 * Graph message flag status values.
 */
export type GraphFlagStatus = 'notFlagged' | 'flagged' | 'complete';

/**
 * Graph message importance values.
 */
export type GraphImportance = 'low' | 'normal' | 'high';

/**
 * User profile from Graph API
 */
export interface OutlookUserProfile {
  emailAddress: string;
  displayName: string;
  id: string;
}

/**
 * Email address in Graph API format
 */
export interface GraphEmailAddress {
  name?: string;
  address: string;
}

/**
 * Mail folder from Graph API
 */
export interface GraphMailFolder {
  id: string;
  displayName: string;
  parentFolderId?: string;
  childFolderCount?: number;
  unreadItemCount?: number;
  totalItemCount?: number;
  isHidden?: boolean;
  '@odata.type'?: string;
}

/**
 * Message from Graph API
 */
const SUBMISSION_PROPERTY = 'String {24927b43-29b6-4fbe-94fd-7efbd7e08c4b} Name IntentMailSubmission';

export interface GraphMessage {
  id: string;
  parentFolderId?: string;
  createdDateTime?: string;
  '@removed'?: { reason?: string };
  conversationId: string;
  subject: string;
  bodyPreview: string;
  body: {
    contentType: string;
    content: string;
  };
  from: {
    emailAddress: GraphEmailAddress;
  };
  toRecipients: Array<{ emailAddress: GraphEmailAddress }>;
  ccRecipients?: Array<{ emailAddress: GraphEmailAddress }>;
  bccRecipients?: Array<{ emailAddress: GraphEmailAddress }>;
  receivedDateTime: string;
  sentDateTime: string;
  hasAttachments: boolean;
  isRead: boolean;
  isDraft: boolean;
  flag?: {
    flagStatus: GraphFlagStatus;
  };
  importance?: GraphImportance;
  categories?: string[];
  internetMessageId?: string;
  conversationIndex?: string;
}

/** Provider draft payload. The caller binds identity to the account before building this value. */
export interface GraphDraftInput {
  subject: string;
  body: { contentType: 'Text' | 'HTML'; content: string };
  toRecipients: Array<{ emailAddress: GraphEmailAddress }>;
  ccRecipients?: Array<{ emailAddress: GraphEmailAddress }>;
  bccRecipients?: Array<{ emailAddress: GraphEmailAddress }>;
  attachments?: Array<{
    '@odata.type': '#microsoft.graph.fileAttachment';
    name: string;
    contentType: string;
    contentBytes: string;
    contentId?: string;
  }>;
}

/**
 * Messages response from Graph API
 */
export interface GraphMessagesResponse {
  value: GraphMessage[];
  '@odata.nextLink'?: string;
  '@odata.deltaLink'?: string;
}

/**
 * Patch payload for updating a message. All fields optional; only the
 * provided ones are sent to Graph.
 */
export interface MessageUpdate {
  isRead?: boolean;
  flag?: { flagStatus: GraphFlagStatus };
  importance?: GraphImportance;
  categories?: string[];
}

/**
 * Well-known Graph mail folders that can be addressed by name in a path
 * segment (no folder-id lookup required).
 */
export const WELL_KNOWN_FOLDERS = [
  'archive',
  'inbox',
  'drafts',
  'sentitems',
  'deleteditems',
  'junkemail',
  'clutter',
  'conflicts',
  'localfailures',
  'outbox',
  'recoverableitemsdeletions',
  'scheduled',
  'searchfolders',
  'serverfailures',
  'syncissues',
] as const;

export type WellKnownFolder = (typeof WELL_KNOWN_FOLDERS)[number];

/**
 * Options controlling client behavior.
 */
export interface OutlookClientOptions {
  /** Retry policy for transient throttling/5xx failures. */
  retryPolicy?: RetryPolicy;
  /**
   * Invoked when the client transparently refreshes the access token after a
   * 401. Use this to persist the new tokens (e.g. into account storage).
   */
  onTokensRefreshed?: (tokens: OAuthTokens) => void | Promise<void>;
}

/**
 * Resolve a destination into a Graph folder path segment.
 *
 * Graph accepts well-known folder names ("archive", "deleteditems", …)
 * directly in the path in place of a folder id, so callers can pass either a
 * concrete folder id or a well-known name.
 */
export function resolveWellKnownFolder(destination: string): string {
  const normalized = destination.trim().toLowerCase().replace(/[\s_-]/g, '');
  const aliases: Record<string, WellKnownFolder> = {
    archive: 'archive',
    trash: 'deleteditems',
    deleted: 'deleteditems',
    deleteditems: 'deleteditems',
    junk: 'junkemail',
    spam: 'junkemail',
    junkemail: 'junkemail',
    inbox: 'inbox',
    drafts: 'drafts',
    sent: 'sentitems',
    sentitems: 'sentitems',
    outbox: 'outbox',
  };

  if (normalized in aliases) {
    return aliases[normalized];
  }
  if ((WELL_KNOWN_FOLDERS as readonly string[]).includes(normalized)) {
    return normalized;
  }
  // Otherwise treat the input as a concrete folder id.
  return destination;
}

/**
 * Parse a Graph response body, tolerating empty bodies (204 No Content from
 * DELETE, 202 Accepted from sendMail). Returns `undefined` (cast to T) when
 * there is nothing to parse.
 */
async function parseGraphBody<T>(response: Response): Promise<T> {
  if (response.status === 204 || response.status === 202) {
    return undefined as T;
  }
  const text = await response.text();
  if (!text) {
    return undefined as T;
  }
  return JSON.parse(text) as T;
}

/** Keep ownership of the HTTP body until its bounded consumer finishes, including cancellation. */
async function consumeGraphBytes<T>(response: Response, check: () => void,
  consume: (bytes: AsyncIterable<Uint8Array>, expectedSize?: number) => Promise<T>, parent?: AbortSignal, allowEmpty = true): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort(parent?.reason);
  parent?.addEventListener('abort', abort, { once: true }); if (parent?.aborted) abort();
  const timer = setTimeout(() => controller.abort(new DOMException('Archive body budget exhausted', 'TimeoutError')), 60_000);
  const { signal } = controller;
  const reader = response.body?.getReader();
  const cancel = () => { void reader?.cancel(signal.reason).catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    check(); signal.throwIfAborted();
    if (!reader) throw new BlobError('BLOB_UNAVAILABLE');
    const length = response.headers.get('content-length');
    const encoding = response.headers.get('content-encoding');
    const expected = length !== null && (!encoding || encoding === 'identity') ? Number(length) : undefined;
    if (expected !== undefined && (!/^\d+$/.test(length!) || !Number.isSafeInteger(expected) || expected < 0)) throw new BlobError('BLOB_INVALID');
    if (expected !== undefined && expected > MAX_ARCHIVE_BYTES) throw new BlobError('BLOB_TOO_LARGE');
    const chunks = async function* () {
      let size = 0;
      for (;;) {
        check(); signal.throwIfAborted();
        const next = await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
          const stop = () => { signal.removeEventListener('abort', stop); reject(signal.reason); };
          signal.addEventListener('abort', stop, { once: true });
          reader.read().then(value => { signal.removeEventListener('abort', stop); resolve(value); },
            error => { signal.removeEventListener('abort', stop); reject(error); });
          if (signal.aborted) stop();
        });
        check(); signal.throwIfAborted();
        if (next.done) break;
        size += next.value.length;
        if (size > MAX_ARCHIVE_BYTES) throw new BlobError('BLOB_TOO_LARGE');
        yield next.value;
      }
      if (expected !== undefined && size !== expected) throw new BlobError('BLOB_TRUNCATED');
      if (!allowEmpty && !size) throw new BlobError('BLOB_TRUNCATED');
    };
    const result = await consume(chunks(), expected); check(); signal.throwIfAborted(); return result;
  } finally {
    clearTimeout(timer); parent?.removeEventListener('abort', abort); signal.removeEventListener('abort', cancel);
    // Never wait on an uncooperative source to release the sync lease.
    void reader?.cancel().catch(() => undefined);
    try { reader?.releaseLock(); } catch { /* A pending read will settle after cancellation. */ }
  }
}

/**
 * Outlook Graph API client
 */
export class OutlookClient {
  private archiveAccountId?: number;
  /** A retained client cannot be repurposed for another archive account. */
  bindArchiveAccount(accountId: number): this {
    if (!Number.isSafeInteger(accountId) || accountId < 1 || (this.archiveAccountId !== undefined && this.archiveAccountId !== accountId)) throw new GraphLinkError();
    this.archiveAccountId = accountId;
    return this;
  }
  private guardIdentity(url: string): void {
    const parts = JSON.parse(collectionKey(new URL(url).pathname)) as string[];
    if (parts[2] !== 'messages' || !parts[3]) return;
    const accountId = this.archiveAccountId ?? (hasAccessContext() ? requireAccount() : undefined);
    if (accountId !== undefined) guardGraphMessageIdentity(accountId, parts[3]);
  }
  private oauth: OutlookOAuth;
  private retryPolicy: RetryPolicy;
  private onTokensRefreshed?: (tokens: OAuthTokens) => void | Promise<void>;

  constructor(oauth: OutlookOAuth, options: OutlookClientOptions = {}) {
    this.oauth = oauth;
    this.retryPolicy = options.retryPolicy ?? DEFAULT_RETRY_POLICY;
    this.onTokensRefreshed = options.onTokensRefreshed;
  }

  /**
   * Refresh the access token using the stored refresh token, persisting the
   * new tokens via the optional callback. Used as a 401 recovery step.
   */
  private async refreshTokens(): Promise<void> {
    const creds = this.oauth.getCredentials();
    if (!creds?.refreshToken) {
      throw new Error('Cannot refresh Graph token: no refresh token available');
    }
    const newTokens = await this.oauth.refreshAccessToken(creds.refreshToken);
    this.oauth.setCredentials(newTokens);
    if (this.onTokensRefreshed) {
      await this.onTokensRefreshed(newTokens);
    }
  }

  /**
   * Make an authenticated Graph API request.
   *
   * Handles three things the naive implementation got wrong:
   *  1. Absolute `@odata.nextLink` / `@odata.deltaLink` URLs are used as-is
   *     (not prefixed with the API base — that broke pagination/delta past
   *     page 1).
   *  2. Empty 202/204 bodies are tolerated (DELETE/sendMail no longer throw
   *     on `.json()` of an empty body).
   *  3. Transient throttling (429) and 5xx are retried with backoff, and a
   *     single 401 triggers a token refresh + one retry.
   */
  private async request<T>(endpoint: string, options: RequestInit = {}, consume?: (response: Response) => Promise<T>, intent?: 'draft'): Promise<T> {
    const syncSignal = currentSyncSignal();
    if (syncSignal) options = { ...options, signal: options.signal ? AbortSignal.any([options.signal, syncSignal]) : syncSignal };
    const url = validateGraphLink(endpoint.startsWith('http') ? endpoint : `${GRAPH_API_BASE}${endpoint}`);
    const method = (options.method ?? 'GET').toUpperCase();
    // Cursor reads may replay; an ambiguous send/move/write response must not double-apply a mutation.
    const replayable = ['GET', 'HEAD'].includes(method) || (method === 'POST' && new URL(url).pathname === '/v1.0/me/translateExchangeIds');
    const retryPolicy = replayable ? this.retryPolicy : { ...this.retryPolicy, maxRetries: 0 };

    const doFetch = (signal: AbortSignal): Promise<Response> => {
      currentSyncSignal()?.throwIfAborted();
      guardProviderRequest('outlook', url, options.method ?? 'GET', intent);
      this.guardIdentity(url);
      const accessToken = this.oauth.getAccessToken();
      return fetch(url, {
        ...options,
        signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal,
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Prefer: 'IdType="ImmutableId"',
          ...options.headers,
        },
      });
    };

    let response = await fetchWithRetry(doFetch, retryPolicy, { signal: options.signal ?? undefined });

    // Single 401 -> refresh -> retry.
    if (response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
      options.signal?.throwIfAborted();
      await this.refreshTokens();
      options.signal?.throwIfAborted();
      response = await fetchWithRetry(doFetch, retryPolicy, { signal: options.signal ?? undefined });
    }

    if (!response.ok) {
      let graphCode: string | undefined;
      try {
        const body = JSON.parse(await response.text()) as { error?: { code?: string } };
        const code = body.error?.code?.toLowerCase();
        if (['syncstatenotfound', 'errorinvalidsyncstatedata', 'invaliddeltatoken', 'resyncrequired'].includes(code ?? '')) graphCode = code;
      } catch { /* Never reflect arbitrary provider response text. */ }
      const retryAfter = replayable ? parseRetryAfter(response.headers.get('retry-after')) : undefined;
      throw new GraphRequestError(response.status, graphCode,
        retryAfter === undefined ? undefined : Math.min(Number.MAX_SAFE_INTEGER, Date.now() + retryAfter));
    }

    return consume ? consume(response) : parseGraphBody<T>(response);
  }

  private consumeBytes<T>(path: string, consume: (bytes: AsyncIterable<Uint8Array>, expectedSize?: number) => Promise<T>, allowEmpty = true): Promise<T> {
    const check = () => { currentSyncSignal()?.throwIfAborted(); guardProviderRequest('outlook', `${GRAPH_API_BASE}${path}`, 'GET'); this.guardIdentity(`${GRAPH_API_BASE}${path}`); };
    return this.request(path, { headers: { Accept: 'application/octet-stream' } },
      response => consumeGraphBytes(response, check, consume, currentSyncSignal(), allowEmpty));
  }

  /** Provider-returned MIME; Graph may render MIME from its internal message representation. */
  consumeMessageSource<T>(messageId: string, consume: (bytes: AsyncIterable<Uint8Array>, expectedSize?: number) => Promise<T>): Promise<T> {
    return this.consumeBytes(`/me/messages/${encodeURIComponent(messageId)}/$value`, consume, false);
  }

  consumeAttachmentSource<T>(messageId: string, attachmentId: string, consume: (bytes: AsyncIterable<Uint8Array>, expectedSize?: number) => Promise<T>): Promise<T> {
    return this.consumeBytes(`/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}/$value`, consume);
  }

  /**
   * Get user profile
   */
  async getUserProfile(): Promise<OutlookUserProfile> {
    const data = await this.request<{ mail: string; userPrincipalName?: string; displayName: string; id: string }>('/me');

    return {
      // Personal/consumer accounts can have a null `mail`; fall back to UPN.
      emailAddress: data.mail || data.userPrincipalName || '',
      displayName: data.displayName,
      id: data.id,
    };
  }

  /**
   * List messages (paginated)
   */
  async listMessages(options: {
    maxResults?: number;
    pageToken?: string;
  }): Promise<GraphMessagesResponse> {
    const params = new URLSearchParams();

    if (options.maxResults) {
      params.set('$top', options.maxResults.toString());
    }

    // Select only fields we need to reduce payload size
    params.set('$select', MESSAGE_SELECT_FIELDS);
    params.set('$orderby', 'receivedDateTime desc');

    // A page token is an absolute @odata.nextLink — use it verbatim.
    const endpoint = options.pageToken ? validateGraphLink(options.pageToken, '/v1.0/me/messages') : `/me/messages?${params}`;

    return this.request<GraphMessagesResponse>(endpoint);
  }

  /**
   * Get delta changes (incremental sync)
   */
  async getDelta(folderId: string, deltaLink?: string): Promise<GraphMessagesResponse> {
    const initial = graphDeltaUrl(folderId);
    const endpoint = deltaLink ? validateGraphLink(deltaLink, new URL(initial).pathname) : initial;
    return this.request<GraphMessagesResponse>(endpoint, { headers: { Prefer: 'IdType="ImmutableId", odata.maxpagesize=100' } });
  }

  async listFolderPage(parentId: string | null, nextLink?: string): Promise<{ value: GraphMailFolder[]; '@odata.nextLink'?: string }> {
    const initial = graphFolderUrl(parentId);
    return this.request(nextLink ? validateGraphLink(nextLink, new URL(initial).pathname) : initial);
  }

  /** ID-format conversion changes no mailbox resource; User.Read is part of archive consent. */
  async translateIds(inputIds: string[]): Promise<Array<{ sourceId: string; targetId?: string }>> {
    if (!inputIds.length || inputIds.length > 1000) throw new Error('Invalid ID translation batch');
    const result = await this.request<unknown>('/me/translateExchangeIds', {
      method: 'POST', body: JSON.stringify({ inputIds, sourceIdType: 'restId', targetIdType: 'restImmutableEntryId' }),
    });
    const values = result && typeof result === 'object' ? (result as { value?: unknown }).value : undefined;
    if (!Array.isArray(values) || values.length > inputIds.length || values.some((value: unknown) => {
      if (!value || typeof value !== 'object') return true;
      const row = value as Record<string, unknown>;
      return typeof row.sourceId !== 'string' || !row.sourceId || row.sourceId.length > 2048 ||
        row.targetId !== undefined && (typeof row.targetId !== 'string' || !row.targetId || row.targetId.length > 2048);
    })) throw diagnosticError('GRAPH_SYNC_INCOMPLETE');
    return values as Array<{ sourceId: string; targetId?: string }>;
  }

  /**
   * Get single message by ID
   */
  async getMessage(messageId: string): Promise<GraphMessage> {
    return this.request<GraphMessage>(
      `/me/messages/${encodeURIComponent(messageId)}?$select=${MESSAGE_SELECT_FIELDS}`
    );
  }

  /**
   * Send message
   */
  async findSentSubmission(receipt: string): Promise<string | undefined> {
    if (!/^[a-f0-9-]{36}$/.test(receipt)) throw new Error('Invalid receipt');
    const filter = "singleValueExtendedProperties/Any(ep: ep/id eq '" + SUBMISSION_PROPERTY + "' and ep/value eq '" + receipt + "')";
    const params = new URLSearchParams({'$select':'id','$filter':filter,'$top':'2'});
    const page = await this.request<GraphMessagesResponse>('/me/mailFolders/sentitems/messages?' + params);
    if (page.value.length || page['@odata.nextLink']) {
      return page.value.length === 1 && !page['@odata.nextLink'] ? page.value[0].id : undefined;
    }
    params.set('$filter', "internetMessageId eq '<" + receipt + "@intentmail.invalid>'");
    const mime = await this.request<GraphMessagesResponse>('/me/mailFolders/sentitems/messages?' + params);
    return mime.value.length === 1 && !mime['@odata.nextLink'] ? mime.value[0].id : undefined;
  }

  async sendMime(raw: string): Promise<void> {
    await this.request<void>('/me/sendMail',{
      method:'POST',headers:{'Content-Type':'text/plain'},body:Buffer.from(raw).toString('base64'),
    });
  }

  async sendMessage(message: {
    subject: string;
    body: {
      contentType: 'Text' | 'HTML';
      content: string;
    };
    toRecipients: Array<{ emailAddress: GraphEmailAddress }>;
    ccRecipients?: Array<{ emailAddress: GraphEmailAddress }>;
    bccRecipients?: Array<{ emailAddress: GraphEmailAddress }>;
    internetMessageId?: string;
    attachments?: Array<{
      '@odata.type': '#microsoft.graph.fileAttachment';
      name: string;
      contentType: string;
      contentBytes: string;
      contentId?: string;
    }>;
  }, receipt?: string): Promise<void> {
    const submitted = receipt ? {...message,singleValueExtendedProperties:[{id:SUBMISSION_PROPERTY,value:receipt}]} : message;
    await this.request<void>('/me/sendMail', {
      method: 'POST',
      body: JSON.stringify({ message:submitted,saveToSentItems:true }),
    });
  }

  /** Create a provider draft. This endpoint saves only; it never submits mail. */
  async createDraftMessage(draft: GraphDraftInput): Promise<GraphMessage> {
    return this.request<GraphMessage>('/me/messages', {
      method: 'POST',
      body: JSON.stringify(draft),
    }, undefined, 'draft');
  }

  /** Create a real in-thread reply draft from base64 encoded RFC 5322 MIME. */
  async createReplyDraftMessage(messageId: string, mimeBase64: string): Promise<GraphMessage> {
    if (!messageId || messageId.length > 2048 || !/^[A-Za-z0-9+/]+={0,2}$/.test(mimeBase64) || mimeBase64.length > 96 * 1024 * 1024) {
      throw new Error('Invalid reply draft input');
    }
    return this.request<GraphMessage>(`/me/messages/${encodeURIComponent(messageId)}/createReply`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: mimeBase64,
    }, undefined, 'draft');
  }

  /** Bind a draft write to the version just observed on Graph. */
  async getDraftRevision(draftId: string): Promise<string> {
    if (!draftId || draftId.length > 2048) throw new Error('Invalid draft ID');
    const current = await this.request<{ isDraft?: boolean; '@odata.etag'?: string }>(
      `/me/messages/${encodeURIComponent(draftId)}?$select=isDraft`);
    const etag = current['@odata.etag'];
    if (!current.isDraft || typeof etag !== 'string' || !/^(?:W\/)?"[!#-~]+"$/.test(etag) || etag.includes(',')) {
      throw new Error('A versioned Outlook draft is required');
    }
    return etag;
  }

  async getDraftSnapshot(draftId: string) {
    const revision = await this.getDraftRevision(draftId);
    const metadata = await this.request<{ conversationId?: string }>(
      `/me/messages/${encodeURIComponent(draftId)}?$select=conversationId`);
    const raw = await this.consumeMessageSource(draftId, async bytes => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of bytes) chunks.push(chunk);
      return Buffer.concat(chunks);
    });
    if (await this.getDraftRevision(draftId) !== revision) throw new Error('Outlook draft revision changed');
    return { revision, threadId: metadata.conversationId, raw };
  }

  private async draftWriteHeaders(draftId: string, expected?: string): Promise<Record<string, string>> {
    const current = await this.getDraftRevision(draftId);
    if (expected !== undefined && current !== expected) throw new Error('Outlook draft revision changed');
    return { 'If-Match': current };
  }

  /** Update an existing provider draft in place, preserving its provider identity. */
  async updateDraftMessage(draftId: string, draft: GraphDraftInput, expected?: string): Promise<GraphMessage> {
    const headers = await this.draftWriteHeaders(draftId, expected);
    return this.request<GraphMessage>(`/me/messages/${encodeURIComponent(draftId)}`, {
      method: 'PATCH', headers,
      body: JSON.stringify(draft),
    }, undefined, 'draft');
  }

  /** Delete an existing provider draft; this operation cannot send it. */
  async deleteDraftMessage(draftId: string, expected?: string): Promise<void> {
    const headers = await this.draftWriteHeaders(draftId, expected);
    await this.request<void>(`/me/messages/${encodeURIComponent(draftId)}`, { method: 'DELETE', headers }, undefined, 'draft');
  }

  /**
   * Update message fields (read state, flag, importance, categories).
   */
  async updateMessage(messageId: string, update: MessageUpdate): Promise<GraphMessage> {
    return this.request<GraphMessage>(`/me/messages/${encodeURIComponent(messageId)}`, {
      method: 'PATCH',
      body: JSON.stringify(update),
    });
  }

  /**
   * Mark a message read or unread.
   */
  async setRead(messageId: string, isRead: boolean): Promise<GraphMessage> {
    return this.updateMessage(messageId, { isRead });
  }

  /**
   * Flag a message for follow-up.
   */
  async setFlag(messageId: string): Promise<GraphMessage> {
    return this.updateMessage(messageId, { flag: { flagStatus: 'flagged' } });
  }

  /**
   * Clear a message's follow-up flag.
   */
  async clearFlag(messageId: string): Promise<GraphMessage> {
    return this.updateMessage(messageId, { flag: { flagStatus: 'notFlagged' } });
  }

  /**
   * Set a message's importance.
   */
  async setImportance(messageId: string, importance: GraphImportance): Promise<GraphMessage> {
    return this.updateMessage(messageId, { importance });
  }

  /**
   * Add categories (labels) to message
   */
  async addCategories(messageId: string, categories: string[]): Promise<GraphMessage> {
    // Get current categories
    const message = await this.getMessage(messageId);
    const currentCategories = message.categories || [];

    // Merge and deduplicate
    const newCategories = Array.from(new Set([...currentCategories, ...categories]));

    return this.updateMessage(messageId, { categories: newCategories });
  }

  /**
   * Remove categories from message
   */
  async removeCategories(messageId: string, categoriesToRemove: string[]): Promise<GraphMessage> {
    // Get current categories
    const message = await this.getMessage(messageId);
    const currentCategories = message.categories || [];

    // Filter out categories to remove
    const newCategories = currentCategories.filter((cat) => !categoriesToRemove.includes(cat));

    return this.updateMessage(messageId, { categories: newCategories });
  }

  /**
   * List all pages of the folder hierarchy, including hidden and nested folders.
   */
  async listFolders(options: { top?: number } = {}): Promise<GraphMailFolder[]> {
    const folders = new Map<string, GraphMailFolder>(); const seenLinks = new Set<string>();
    const queue: Array<{ parentId: string | null; link?: string }> = [{ parentId: null }];
    while (queue.length) {
      const item = queue.shift()!; const initial = new URL(graphFolderUrl(item.parentId));
      initial.searchParams.set('$top', String(options.top ?? 100));
      const link = item.link ?? initial.href;
      validateGraphLink(link, initial.pathname);
      if (seenLinks.has(link)) throw new GraphLinkError(); seenLinks.add(link);
      const response: { value: GraphMailFolder[]; '@odata.nextLink'?: string } = await this.request(link);
      if (response['@odata.nextLink']) queue.unshift({ ...item, link: response['@odata.nextLink'] });
      for (const folder of response.value) {
        if (!folders.has(folder.id) && (folder.childFolderCount ?? 0) > 0) queue.push({ parentId: folder.id });
        folders.set(folder.id, folder);
      }
    }
    return [...folders.values()];
  }

  /**
   * Move message to a folder. The destination may be a concrete folder id or
   * a well-known folder name (e.g. "archive", "deleteditems").
   */
  async moveMessage(messageId: string, destination: string): Promise<GraphMessage> {
    const destinationId = resolveWellKnownFolder(destination);
    return this.request<GraphMessage>(`/me/messages/${encodeURIComponent(messageId)}/move`, {
      method: 'POST',
      body: JSON.stringify({ destinationId }),
    });
  }

  /**
   * Archive a message (move to the well-known Archive folder).
   */
  async archiveMessage(messageId: string): Promise<GraphMessage> {
    return this.moveMessage(messageId, 'archive');
  }

  /**
   * Delete message (moves to Deleted Items per Graph semantics).
   */
  async deleteMessage(messageId: string): Promise<void> {
    await this.request<void>(`/me/messages/${encodeURIComponent(messageId)}`, {
      method: 'DELETE',
    });
  }

  /**
   * List attachments for a message
   */
  async listAttachments(messageId: string): Promise<Array<{
    id: string;
    name: string;
    contentType: string;
    size: number;
    isInline: boolean;
    contentId?: string;
    '@odata.type'?: string;
  }>> {
    type Metadata = { id: string; name: string; contentType: string; size: number; isInline: boolean; contentId?: string; '@odata.type'?: string };
    const path = `/v1.0/me/messages/${encodeURIComponent(messageId)}/attachments`;
    let link: string | undefined = `https://graph.microsoft.com${path}?$select=id,name,contentType,size,isInline`;
    const attachments: Metadata[] = []; const seen = new Set<string>();
    while (link) {
      validateGraphLink(link, path);
      if (seen.has(link)) throw new GraphLinkError(); seen.add(link);
      const response: { value: Metadata[]; '@odata.nextLink'?: string } = await this.request(link);
      attachments.push(...response.value); link = response['@odata.nextLink'];
    }
    return attachments;
  }

  /**
   * Get attachment data
   */
  async getAttachment(
    messageId: string,
    attachmentId: string
  ): Promise<{ data: string; size: number; name: string; contentType: string }> {
    const response = await this.request<{
      '@odata.type': string;
      id: string;
      name: string;
      contentType: string;
      size: number;
      contentBytes?: string;
    }>(`/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`);

    // Only fileAttachment carries contentBytes; itemAttachment / reference
    // attachments do not and must be guarded by the caller.
    if (response['@odata.type'] !== '#microsoft.graph.fileAttachment') {
      throw new Error(
        `Attachment ${encodeURIComponent(attachmentId)} is a ${response['@odata.type']}, not a file attachment; binary content is unavailable.`
      );
    }

    return {
      data: response.contentBytes ?? '',
      size: response.size,
      name: response.name,
      contentType: response.contentType,
    };
  }
}

/**
 * Create Outlook Graph API client
 */
export function createOutlookClient(
  oauth: OutlookOAuth,
  options: OutlookClientOptions = {}
): OutlookClient {
  return new OutlookClient(oauth, options);
}
