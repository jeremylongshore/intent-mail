/**
 * Gmail API Client
 *
 * Wrapper around Google APIs client for Gmail operations.
 */

import type { gmail_v1 } from 'googleapis';
import { googleLibrary } from '../google-library.js';
import { GmailOAuth } from './oauth.js';
import { guardProviderRequest } from '../../security/provider-policy.js';
import { currentSyncSignal } from '../../sync/account-lease.js';
import { boundedGmailRequest } from './retry.js';
import { MAX_ARCHIVE_BYTES } from '../../storage/blob-store.js';
import {
  GmailMessage,
  GmailMessageFormat,
  GmailHistoryRecord,
  GmailLabel,
  GmailMessageMetadata,
} from './types.js';

/**
 * Gmail API client wrapper
 */
export class GmailClient {
  private gmail: gmail_v1.Gmail;
  private userId = 'me'; // Special value for authenticated user

  constructor(oauth: GmailOAuth, retryOptions: { maxRetries?: number; maxElapsedMs?: number } = {}) {
    const auth = oauth.getClient();
    const request = auth.transporter.request.bind(auth.transporter);
    auth.transporter.request = <T>(options: Parameters<typeof auth.transporter.request>[0] = {}): ReturnType<typeof request<T>> => {
      const check = () => { currentSyncSignal()?.throwIfAborted(); guardProviderRequest('gmail', String(options.url), options.method ?? 'GET'); };
      check();
      const syncSignal = currentSyncSignal();
      const signal = syncSignal ? (options.signal ? AbortSignal.any([syncSignal, options.signal]) : syncSignal) : options.signal;
      const adapter = options.adapter;
      const observer = options.retryConfig?.retryBackoff;
      const configuredRetries = options.retryConfig?.retry;
      return boundedGmailRequest<Awaited<ReturnType<typeof request<T>>>>(attemptSignal => request<T>({ ...options, signal: attemptSignal,
        retry: false, retryConfig: { retry: 0 },
        adapter: (attempt, defaultAdapter) => {
          try { currentSyncSignal()?.throwIfAborted(); guardProviderRequest('gmail', String(attempt.url), attempt.method ?? 'GET'); }
          catch (error) { attempt.retry = false; throw error; }
          return adapter ? adapter(attempt, defaultAdapter) : defaultAdapter(attempt);
        } }), check, { method: options.method ?? 'GET', signal: signal ?? undefined,
        maxRetries: options.retry === false ? 0 : Math.min(4, configuredRetries ?? 4, retryOptions.maxRetries ?? 4),
        maxElapsedMs: retryOptions.maxElapsedMs,
        onRetry: observer ? (error, waitMs) => observer(error as Parameters<typeof observer>[0], waitMs) : undefined });
    };
    this.gmail = googleLibrary().gmail({ version: 'v1', auth });
  }

  /**
   * Get user's email address
   */
  async getUserProfile(): Promise<{ emailAddress: string; messagesTotal: number; historyId: string }> {
    const response = await this.gmail.users.getProfile({ userId: this.userId });

    return {
      emailAddress: response.data.emailAddress || '',
      messagesTotal: response.data.messagesTotal || 0,
      historyId: response.data.historyId || '',
    };
  }

  /**
   * Get a single message by ID
   */
  async getMessage(
    messageId: string,
    format: GmailMessageFormat = GmailMessageFormat.FULL
  ): Promise<GmailMessage> {
    const response = await this.gmail.users.messages.get({
      userId: this.userId,
      id: messageId,
      format,
    }, { maxContentLength: Math.ceil(MAX_ARCHIVE_BYTES * 4 / 3) + 1024 * 1024 });

    return response.data as GmailMessage;
  }

  /**
   * List messages with optional query
   * https://support.google.com/mail/answer/7190?hl=en (Gmail search operators)
   */
  async listMessages(params: {
    query?: string;
    labelIds?: string[];
    maxResults?: number;
    pageToken?: string;
    includeSpamTrash?: boolean;
  }): Promise<{
    messages: GmailMessageMetadata[];
    nextPageToken?: string;
    resultSizeEstimate: number;
  }> {
    const response = await this.gmail.users.messages.list({
      userId: this.userId,
      q: params.query,
      labelIds: params.labelIds,
      maxResults: params.maxResults || 50,
      pageToken: params.pageToken,
      includeSpamTrash: params.includeSpamTrash,
    });

    return {
      messages: (response.data.messages || []) as GmailMessageMetadata[],
      nextPageToken: response.data.nextPageToken || undefined,
      resultSizeEstimate: response.data.resultSizeEstimate || 0,
    };
  }

  /**
   * Get message history (changes since historyId)
   * https://developers.google.com/gmail/api/reference/rest/v1/users.history/list
   */
  async listHistory(params: {
    startHistoryId: string;
    historyTypes?: string[];
    labelId?: string;
    maxResults?: number;
    pageToken?: string;
  }): Promise<{
    history: GmailHistoryRecord[];
    nextPageToken?: string;
    historyId: string;
  }> {
    const response = await this.gmail.users.history.list({
      userId: this.userId,
      startHistoryId: params.startHistoryId,
      historyTypes: params.historyTypes,
      labelId: params.labelId,
      maxResults: params.maxResults || 100,
      pageToken: params.pageToken,
    });

    return {
      history: (response.data.history || []) as GmailHistoryRecord[],
      nextPageToken: response.data.nextPageToken || undefined,
      historyId: response.data.historyId || '',
    };
  }

  /**
   * Batch get multiple messages
   * More efficient than individual getMessage calls
   */
  async batchGetMessages(
    messageIds: string[],
    format: GmailMessageFormat = GmailMessageFormat.FULL
  ): Promise<GmailMessage[]> {
    // Gmail API doesn't have a native batch get, so we use batch requests
    const messages: GmailMessage[] = [];

    // Process in chunks of 100 (API limit)
    const chunkSize = 100;
    for (let i = 0; i < messageIds.length; i += chunkSize) {
      const chunk = messageIds.slice(i, i + chunkSize);

      const promises = chunk.map((id) => this.getMessage(id, format));
      const results = await Promise.all(promises);

      messages.push(...results);
    }

    return messages;
  }

  /**
   * Get all labels
   */
  async listLabels(): Promise<GmailLabel[]> {
    const response = await this.gmail.users.labels.list({
      userId: this.userId,
    });

    return (response.data.labels || []).map((label) => ({
      id: label.id || '',
      name: label.name || '',
      type: label.type === 'system' ? 'system' : 'user',
      messageListVisibility: label.messageListVisibility as 'show' | 'hide',
      labelListVisibility: label.labelListVisibility as 'labelShow' | 'labelHide',
    }));
  }

  /**
   * Modify message labels
   */
  async modifyMessageLabels(
    messageId: string,
    addLabelIds?: string[],
    removeLabelIds?: string[]
  ): Promise<GmailMessage> {
    const response = await this.gmail.users.messages.modify({
      userId: this.userId,
      id: messageId,
      requestBody: {
        addLabelIds,
        removeLabelIds,
      },
    });

    return response.data as GmailMessage;
  }

  /**
   * Trash a message
   */
  async trashMessage(messageId: string): Promise<GmailMessage> {
    const response = await this.gmail.users.messages.trash({
      userId: this.userId,
      id: messageId,
    });

    return response.data as GmailMessage;
  }

  /**
   * Untrash a message
   */
  async untrashMessage(messageId: string): Promise<GmailMessage> {
    const response = await this.gmail.users.messages.untrash({
      userId: this.userId,
      id: messageId,
    });

    return response.data as GmailMessage;
  }

  /**
   * Permanently delete a message
   */
  async deleteMessage(messageId: string): Promise<void> {
    await this.gmail.users.messages.delete({
      userId: this.userId,
      id: messageId,
    });
  }

  /**
   * Send a message
   */
  async sendMessage(rawMessage: string, threadId?: string): Promise<GmailMessage> {
    const response = await this.gmail.users.messages.send({
      userId: this.userId,
      requestBody: {
        raw: rawMessage, // Base64url encoded RFC 2822 message
        ...(threadId ? {threadId} : {}),
      },
    }, { retry: false });

    return response.data as GmailMessage;
  }

  /** Save RFC 5322 bytes as a draft; this API never submits the message. */
  async createDraftMessage(rawMessage: string, threadId?: string): Promise<string> {
    const response = await this.gmail.users.drafts.create({
      userId: this.userId,
      requestBody: { message: { raw: rawMessage, ...(threadId ? { threadId } : {}) } },
    });
    if (!response.data.id) throw new Error('Gmail did not return a draft ID');
    return response.data.id;
  }

  async verifiedDraftAlias(address: string): Promise<string> {
    const { data } = await this.gmail.users.settings.sendAs.get({
      userId: this.userId, sendAsEmail: address, fields: 'sendAsEmail,verificationStatus',
    });
    if (data.verificationStatus !== 'accepted' || data.sendAsEmail?.toLowerCase() !== address.toLowerCase()) {
      throw new Error('Draft From identity is not authorized for this account');
    }
    return data.sendAsEmail!;
  }

  async getDraftSnapshot(draftId: string) {
    if (!draftId || draftId.length > 2048) throw new Error('Invalid draft ID');
    const limit = Math.ceil(MAX_ARCHIVE_BYTES * 4 / 3);
    const { data } = await this.gmail.users.drafts.get({
      userId: this.userId, id: draftId, format: 'raw', fields: 'id,message(id,threadId,raw)',
    }, { maxContentLength: limit + 1024 * 1024 });
    const message = data.message;
    if (data.id !== draftId || !message?.id || !message.raw || message.raw.length > limit + 2 ||
        !/^[A-Za-z0-9_-]+={0,2}$/.test(message.raw)) throw new Error('Invalid Gmail draft snapshot');
    const raw = Buffer.from(message.raw, 'base64url');
    if (raw.length > MAX_ARCHIVE_BYTES || raw.toString('base64url') !== message.raw.replace(/=+$/, '')) {
      throw new Error('Invalid Gmail draft encoding');
    }
    return { revision: message.id, threadId: message.threadId, raw };
  }

  async getDraftRevision(draftId: string): Promise<string> {
    if (!draftId || draftId.length > 2048) throw new Error('Invalid draft ID');
    const { data } = await this.gmail.users.drafts.get({
      userId: this.userId, id: draftId, format: 'minimal', fields: 'id,message/id',
    });
    if (data.id !== draftId || !data.message?.id) throw new Error('A versioned Gmail draft is required');
    return data.message.id;
  }

  /** Replace the content of an existing Gmail draft without sending it. */
  async updateDraftMessage(draftId: string, rawMessage: string, expected?: string, threadId?: string): Promise<void> {
    if (!draftId || draftId.length > 2048) throw new Error('Invalid draft ID');
    if (expected !== undefined && await this.getDraftRevision(draftId) !== expected) throw new Error('Gmail draft revision changed');
    await this.gmail.users.drafts.update({
      userId: this.userId,
      id: draftId,
      requestBody: { message: { raw: rawMessage, ...(threadId ? { threadId } : {}) } },
    });
  }

  /** Delete an existing Gmail draft; this API cannot send it. */
  async deleteDraftMessage(draftId: string, expected?: string): Promise<void> {
    if (!draftId || draftId.length > 2048) throw new Error('Invalid draft ID');
    if (expected !== undefined && await this.getDraftRevision(draftId) !== expected) throw new Error('Gmail draft revision changed');
    await this.gmail.users.drafts.delete({ userId: this.userId, id: draftId });
  }

  /**
   * Get attachment data
   */
  async getAttachment(
    messageId: string,
    attachmentId: string
  ): Promise<{ data: string; size: number }> {
    const response = await this.gmail.users.messages.attachments.get({
      userId: this.userId,
      messageId,
      id: attachmentId,
    }, { maxContentLength: Math.ceil(MAX_ARCHIVE_BYTES * 4 / 3) + 1024 * 1024 });

    return {
      data: response.data.data || '',
      size: response.data.size || 0,
    };
  }

  /**
   * Watch for changes (push notifications)
   * Requires setting up Cloud Pub/Sub topic
   */
  async watch(topicName: string, labelIds?: string[]): Promise<{
    historyId: string;
    expiration: string;
  }> {
    const response = await this.gmail.users.watch({
      userId: this.userId,
      requestBody: {
        topicName,
        labelIds,
      },
    });

    return {
      historyId: response.data.historyId || '',
      expiration: response.data.expiration ? String(response.data.expiration) : '',
    };
  }

  /**
   * Stop watching for changes
   */
  async stopWatch(): Promise<void> {
    await this.gmail.users.stop({
      userId: this.userId,
    });
  }
}

/**
 * Create Gmail client from OAuth instance
 */
export function createGmailClient(oauth: GmailOAuth): GmailClient {
  return new GmailClient(oauth);
}
