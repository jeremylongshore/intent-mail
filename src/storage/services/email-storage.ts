import { guardStorageCapability, accountScopeSql, guardAccount, guardResource, storageAccountId } from '../../security/storage-scope.js';
/**
 * Email Storage Service
 *
 * CRUD operations for emails with FTS5 full-text search.
 */

import { getDatabase } from '../database.js';
import { SearchResult, StorageError } from '../../types/storage.js';
import {
  Email,
  EmailAddress,
  EmailFlag,
  EmailRow,
  EmailSearchFilters,
  EmailUpsertInput,
} from '../../types/email.js';
import { htmlToSearchText } from '../html-text.js';
import { compileSearch } from '../../search/filter-to-sql.js';

/**
 * Convert database row to domain object
 */
function rowToEmail(row: EmailRow): Email {
  // Parse JSON arrays
  const toAddresses: EmailAddress[] = JSON.parse(row.to_addresses);
  const ccAddresses: EmailAddress[] = row.cc_addresses ? JSON.parse(row.cc_addresses) : [];
  const bccAddresses: EmailAddress[] = row.bcc_addresses ? JSON.parse(row.bcc_addresses) : [];
  const labels: string[] = JSON.parse(row.labels || '[]');
  const rawHeaders = row.raw_headers ? JSON.parse(row.raw_headers) : undefined;

  // Parse flags from comma-separated string
  const flags: EmailFlag[] = row.flags
    ? row.flags.split(',').filter(Boolean).map((f) => f.trim() as EmailFlag)
    : [];

  const email: Email = {
    id: row.id,
    accountId: row.account_id,
    providerMessageId: row.provider_message_id,
    threadId: row.thread_id || undefined,

    // Core fields
    from: {
      address: row.from_address,
      name: row.from_name || undefined,
    },
    to: toAddresses,
    cc: ccAddresses.length > 0 ? ccAddresses : undefined,
    bcc: bccAddresses.length > 0 ? bccAddresses : undefined,
    subject: row.subject,
    bodyText: row.body_text || undefined,
    bodyHtml: row.body_html || undefined,
    snippet: row.snippet || undefined,

    // Metadata
    date: row.date,
    receivedAt: row.received_at || undefined,

    // Flags and labels
    flags,
    labels,

    // Threading
    inReplyTo: row.in_reply_to || undefined,
    references: row.reference_headers || undefined,

    // Sync metadata
    rawHeaders,
    sizeBytes: row.size_bytes || undefined,
    hasAttachments: row.has_attachments === 1,

    // Timestamps
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };

  return email;
}

/**
 * Upsert email (insert or update if exists)
 */
export function upsertEmail(input: EmailUpsertInput): Email {
  guardStorageCapability('sync', 'write');
  guardAccount(input.accountId);
  const db = getDatabase();

  // Serialize arrays to JSON
  const toAddresses = JSON.stringify(input.to);
  const ccAddresses = input.cc ? JSON.stringify(input.cc) : null;
  const bccAddresses = input.bcc ? JSON.stringify(input.bcc) : null;
  const labels = JSON.stringify(input.labels || []);
  const rawHeaders = input.rawHeaders ? JSON.stringify(input.rawHeaders) : null;

  // Serialize flags to comma-separated string
  const flags = input.flags ? input.flags.join(',') : '';

  // HTML-only mail would otherwise be searchable by subject and sender alone.
  const bodyText = input.bodyText?.trim() ? input.bodyText : htmlToSearchText(input.bodyHtml) ?? input.bodyText;

  const stmt = db.prepare(`
    INSERT INTO emails (
      account_id, provider_message_id, thread_id,
      from_address, from_name,
      to_addresses, cc_addresses, bcc_addresses,
      subject, body_text, body_html, snippet,
      date, received_at,
      flags, labels,
      in_reply_to, reference_headers,
      raw_headers, size_bytes, has_attachments
    ) VALUES (
      ?, ?, ?,
      ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?,
      ?, ?,
      ?, ?,
      ?, ?, ?
    )
    ON CONFLICT (account_id, provider_message_id) DO UPDATE SET
      thread_id = excluded.thread_id,
      from_address = excluded.from_address,
      from_name = excluded.from_name,
      to_addresses = excluded.to_addresses,
      cc_addresses = excluded.cc_addresses,
      bcc_addresses = excluded.bcc_addresses,
      subject = excluded.subject,
      body_text = excluded.body_text,
      body_html = excluded.body_html,
      snippet = excluded.snippet,
      date = excluded.date,
      received_at = excluded.received_at,
      flags = excluded.flags,
      labels = excluded.labels,
      in_reply_to = excluded.in_reply_to,
      reference_headers = excluded.reference_headers,
      raw_headers = excluded.raw_headers,
      size_bytes = excluded.size_bytes,
      has_attachments = excluded.has_attachments,
      updated_at = datetime('now')
  `);

  try {
    stmt.run(
      input.accountId,
      input.providerMessageId,
      input.threadId || null,
      input.from.address,
      input.from.name || null,
      toAddresses,
      ccAddresses,
      bccAddresses,
      input.subject,
      bodyText || null,
      input.bodyHtml || null,
      input.snippet || (input.bodyText?.trim() ? null : bodyText?.slice(0, 200)) || null,
      input.date,
      input.receivedAt || null,
      flags,
      labels,
      input.inReplyTo || null,
      input.references || null,
      rawHeaders,
      input.sizeBytes || null,
      input.hasAttachments ? 1 : 0
    );

    // Get the inserted/updated email
    // lastInsertRowid is stale after ON CONFLICT UPDATE and can identify a different message.
    const row = db
      .prepare('SELECT * FROM emails WHERE account_id = ? AND provider_message_id = ?')
      .get(input.accountId, input.providerMessageId) as EmailRow;

    return rowToEmail(row);
  } catch (error) {
    throw new StorageError(
      `Failed to upsert email: ${error instanceof Error ? error.message : String(error)}`,
      'EMAIL_SAVE_ERROR',
      error
    );
  }
}

/**
 * Derive searchable text for HTML-only messages stored before upserts did so.
 * Each batch commits separately; existing text is never replaced, so the command can be rerun.
 */
export function rebuildHtmlText(accountId: number): { accountId: number; updated: number; withoutText: number } {
  guardAccount(accountId); guardStorageCapability('sync');
  const db = getDatabase();
  const empty = "trim(COALESCE(body_text,''), ' ' || char(9,10,13)) = ''";
  const pending = db.prepare(`SELECT id, body_html AS html FROM emails
    WHERE account_id=? AND id>? AND ${empty} AND COALESCE(body_html,'') <> '' ORDER BY id LIMIT 50`);
  // Full-text and embedding triggers follow this column.
  const save = db.prepare(`UPDATE emails SET body_text=?, snippet=COALESCE(NULLIF(snippet,''),?), updated_at=datetime('now')
    WHERE id=? AND account_id=? AND ${empty}`);
  let after = 0; let updated = 0; let withoutText = 0;
  for (;;) {
    const rows = pending.all(accountId, after) as Array<{ id: number; html: string }>;
    if (!rows.length) return { accountId, updated, withoutText };
    guardAccount(accountId); guardStorageCapability('sync');
    db.transaction(() => {
      for (const row of rows) {
        const text = htmlToSearchText(row.html);
        if (text) updated += save.run(text, text.slice(0, 200), row.id, accountId).changes;
        else withoutText++;
      }
    }).immediate();
    after = rows[rows.length - 1].id;
  }
}

/**
 * Get email by ID
 */
export function getEmailById(id: number): Email | null {
  guardResource('email', id);
  const db = getDatabase();

  const stmt = db.prepare('SELECT * FROM emails WHERE id = ?');
  const row = stmt.get(id) as EmailRow | undefined;

  if (!row) {
    return null;
  }

  return rowToEmail(row);
}

/**
 * Get email by provider message ID
 */
export function getEmailByProviderMessageId(
  accountId: number,
  providerMessageId: string
): Email | null {
  guardAccount(accountId);
  const db = getDatabase();

  const stmt = db.prepare(
    'SELECT * FROM emails WHERE account_id = ? AND provider_message_id = ?'
  );
  const row = stmt.get(accountId, providerMessageId) as EmailRow | undefined;

  if (!row) {
    return null;
  }

  return rowToEmail(row);
}

/** Prefer messages whose own text supports an answer; retain eligible attachment-only hits after them. */
export function searchQuestionEvidence(accountId: number, words: string[]): Email[] {
  guardStorageCapability('read');
  if (!words.length) return [];
  const query = [...new Set(words)].map(word => '"' + word.replaceAll('"', '""') + '"').join(' OR ');
  const compiled = compileSearch({ accountId: storageAccountId(accountId), query, limit: 10, offset: 0 });
  const db = getDatabase();
  return db.transaction(() => {
    const ranked = db.prepare(`SELECT e.* FROM emails_fts JOIN emails e ON e.id=emails_fts.rowid
      WHERE emails_fts MATCH ? AND e.account_id=? ORDER BY rank, julianday(e.date) DESC, e.id DESC LIMIT 10`)
      .all(query, accountId) as EmailRow[];
    if (ranked.length < 10) {
      // Every message-text match is already in ranked. Only authorized attachment hits remain.
      const ids = ranked.map(row => row.id);
      const exclude = ids.length ? 'AND e.id NOT IN (' + ids.map(() => '?').join(',') + ')' : '';
      const rest = db.prepare(`SELECT e.* FROM emails e WHERE ${compiled.whereClause} ${exclude}
        ORDER BY julianday(e.date) DESC, e.id DESC LIMIT ?`)
        .all(...compiled.params, ...ids, 10 - ranked.length) as EmailRow[];
      ranked.push(...rest);
    }
    return ranked.map(rowToEmail);
  }).deferred();
}

/**
 * Search emails with filters and FTS5 full-text search
 */
export function searchEmails(filters: EmailSearchFilters): SearchResult<Email> {
  const db = getDatabase();
  const compiled = compileSearch({ ...filters, accountId: storageAccountId(filters.accountId) });
  // Count and page share the same SQLite read snapshot. A later request should
  // use the cursor API when membership must survive concurrent archive changes.
  return db.transaction(() => {
    const { total } = db.prepare(`SELECT COUNT(*) AS total FROM emails e WHERE ${compiled.whereClause}`)
      .get(...compiled.params) as { total: number };
    const rows = db.prepare(`SELECT e.* FROM emails e WHERE ${compiled.whereClause}
      ORDER BY julianday(e.date) DESC, e.id DESC LIMIT ? OFFSET ?`)
      .all(...compiled.params, compiled.filters.limit, compiled.filters.offset) as EmailRow[];
    return { items: rows.map(rowToEmail), total, hasMore: compiled.filters.offset + rows.length < total };
  })();
}

/**
 * Extended search filters including Gmail query syntax
 */
export interface GmailQuerySearchFilters {
  gmailQuery: string;
  accountId?: number;
  limit: number;
  offset: number;
}

/**
 * Search emails using Gmail-style query syntax
 *
 * Supports operators like:
 *   from:user@example.com   to:team@company.com
 *   subject:meeting         has:attachment
 *   is:unread               is:starred
 *   larger:5M               smaller:10K
 *   before:2025-01-01       after:2024-06-01
 *   older_than:7d           newer_than:1m
 *   "exact phrase"          -exclude
 *   term1 OR term2          label:important
 */
export function searchEmailsWithGmailQuery(filters: GmailQuerySearchFilters): SearchResult<Email> {
  return searchEmails({ ...filters, query: filters.gmailQuery });
}

/**
 * Update email flags
 */
export function updateEmailFlags(id: number, flags: EmailFlag[]): void {
  guardStorageCapability('write', 'sync');
  guardResource('email', id);
  const db = getDatabase();

  const flagsStr = flags.join(',');

  const stmt = db.prepare(`
    UPDATE emails
    SET flags = ?,
        updated_at = datetime('now')
    WHERE id = ?
  `);

  const result = stmt.run(flagsStr, id);

  if (result.changes === 0) {
    throw new StorageError(`Email with id ${id} not found`, 'EMAIL_NOT_FOUND');
  }
}

/** Provider action reconciliation must not overwrite flags changed during the remote request. */
export function updateEmailFlagsIfUnchanged(id: number, expectedFlags: string, flags: EmailFlag[]): boolean {
  guardStorageCapability('write'); guardResource('email', id);
  return getDatabase().prepare(`UPDATE emails SET flags=?, updated_at=datetime('now') WHERE id=? AND flags=?`)
    .run(flags.join(','), id, expectedFlags).changes === 1;
}

/** Provider action reconciliation must not overwrite labels changed during the remote request. */
export function updateEmailLabelsIfUnchanged(id: number, expectedLabels: string, labels: string[]): boolean {
  guardStorageCapability('write'); guardResource('email', id);
  return getDatabase().prepare(`UPDATE emails SET labels=?, updated_at=datetime('now') WHERE id=? AND labels=?`)
    .run(JSON.stringify(labels), id, expectedLabels).changes === 1;
}

/**
 * Add labels to email (merge with existing)
 */
export function addLabels(id: number, newLabels: string[]): void {
  guardStorageCapability('write', 'sync');
  guardResource('email', id);
  const db = getDatabase();

  // Get current labels
  const row = db.prepare('SELECT labels FROM emails WHERE id = ?').get(id) as
    | { labels: string }
    | undefined;

  if (!row) {
    throw new StorageError(`Email with id ${id} not found`, 'EMAIL_NOT_FOUND');
  }

  const currentLabels: string[] = JSON.parse(row.labels || '[]');
  const mergedLabels = Array.from(new Set([...currentLabels, ...newLabels]));

  const stmt = db.prepare(`
    UPDATE emails
    SET labels = ?,
        updated_at = datetime('now')
    WHERE id = ?
  `);

  stmt.run(JSON.stringify(mergedLabels), id);
}

/**
 * Remove labels from email
 */
export function removeLabels(id: number, labelsToRemove: string[]): void {
  guardStorageCapability('write', 'sync');
  guardResource('email', id);
  const db = getDatabase();

  // Get current labels
  const row = db.prepare('SELECT labels FROM emails WHERE id = ?').get(id) as
    | { labels: string }
    | undefined;

  if (!row) {
    throw new StorageError(`Email with id ${id} not found`, 'EMAIL_NOT_FOUND');
  }

  const currentLabels: string[] = JSON.parse(row.labels || '[]');
  const filteredLabels = currentLabels.filter((label) => !labelsToRemove.includes(label));

  const stmt = db.prepare(`
    UPDATE emails
    SET labels = ?,
        updated_at = datetime('now')
    WHERE id = ?
  `);

  stmt.run(JSON.stringify(filteredLabels), id);
}

/**
 * Delete email
 */
/** @deprecated Local erasure requires a durable, explicitly confirmed purge plan. */
export function deleteEmail(id: number): never {
  guardStorageCapability('purge'); guardResource('email', id);
  throw new StorageError('Create and confirm an archive purge preview', 'PURGE_PREVIEW_REQUIRED');
}

/**
 * Get emails by thread ID
 */
export function getEmailsByThreadId(threadId: string, accountId?: number): Email[] {
  const db = getDatabase();
  const scopedAccountId = storageAccountId(accountId);
  const scope = scopedAccountId === undefined ? accountScopeSql() : 'account_id = ?';
  const stmt = db.prepare(`SELECT * FROM emails WHERE thread_id = ? AND ${scope} ORDER BY date ASC, id ASC`);
  const rows = stmt.all(...(scopedAccountId === undefined ? [threadId] : [threadId, scopedAccountId])) as EmailRow[];

  return rows.map(rowToEmail);
}

/**
 * Get thread size (count of emails in thread)
 */
export function getThreadSize(threadId: string, accountId?: number): number {
  const db = getDatabase();
  const scopedAccountId = storageAccountId(accountId);
  const scope = scopedAccountId === undefined ? accountScopeSql() : 'account_id = ?';
  const stmt = db.prepare(`SELECT COUNT(*) as count FROM emails WHERE thread_id = ? AND ${scope}`);
  const result = stmt.get(...(scopedAccountId === undefined ? [threadId] : [threadId, scopedAccountId])) as { count: number };

  return result.count;
}
