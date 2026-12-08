import { guardStorageCapability, guardAccount, guardResource } from '../../security/storage-scope.js';
import { getDatabase } from '../database.js';
import { AccountBackend } from '../../types/account.js';
import { StorageError } from '../../types/storage.js';
import { assertSyncLease } from '../../sync/account-lease.js';
import {
  FolderSchema, FolderCursorSchema, MessageSourceSchema,
  type MailFolder, type FolderCursor, type MessageSource, type VersionedCursor,
} from '../../types/sync-state.js';

export function upsertFolder(input: MailFolder): void {
  guardStorageCapability('sync');
  guardAccount(input.accountId);
  assertSyncLease(input.accountId);

  const folder = FolderSchema.parse(input);
  getDatabase().prepare(`INSERT INTO mail_folders (account_id, folder_id, display_name, role, selected)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(account_id, folder_id) DO UPDATE SET
    display_name = excluded.display_name, role = excluded.role, selected = excluded.selected`)
    .run(folder.accountId, folder.folderId, folder.displayName, folder.role ?? null, Number(folder.selected));
}

export function listFolders(accountId: number): MailFolder[] {
  guardAccount(accountId);

  const rows = getDatabase().prepare(`SELECT account_id, folder_id, display_name, role, selected
    FROM mail_folders WHERE account_id = ? ORDER BY folder_id`).all(accountId) as Array<{
      account_id: number; folder_id: string; display_name: string; role: string | null; selected: number;
    }>;
  return rows.map((r) => ({ accountId: r.account_id, folderId: r.folder_id,
    displayName: r.display_name, role: r.role ?? undefined, selected: r.selected === 1 }));
}

export function getFolderCursor(accountId: number, folderId: string): VersionedCursor | null {
  guardAccount(accountId);

  const row = getDatabase().prepare(`SELECT cursor_json, revision, updated_at FROM sync_cursors
    WHERE account_id = ? AND folder_id = ?`).get(accountId, folderId) as
      { cursor_json: string; revision: number; updated_at: string } | undefined;
  return row ? { cursor: FolderCursorSchema.parse(JSON.parse(row.cursor_json)), revision: row.revision, updatedAt: row.updated_at } : null;
}

export function upsertMessageSource(input: MessageSource): void {
  guardStorageCapability('sync');
  guardAccount(input.accountId); guardResource('email', input.emailId);

  const source = MessageSourceSchema.parse(input);
  const db = getDatabase();
  const account = db.prepare('SELECT backend FROM accounts WHERE id = ?').get(source.accountId) as { backend: AccountBackend } | undefined;
  if (account?.backend === AccountBackend.IMAP) {
    const validUid = (value: string) => /^[1-9]\d{0,9}$/.test(value) && Number(value) <= 0xffffffff;
    if (!validUid(source.epoch) || !validUid(source.remoteId)) {
      throw new StorageError('IMAP source identity requires UIDVALIDITY and UID', 'INVALID_SOURCE_IDENTITY');
    }
  }
  db.prepare(`INSERT INTO message_sources (account_id, folder_id, epoch, remote_id, email_id, present, provider_flags)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(account_id, folder_id, epoch, remote_id)
    DO UPDATE SET email_id = excluded.email_id, present = excluded.present,
      provider_flags = COALESCE(excluded.provider_flags, message_sources.provider_flags)`)
    .run(source.accountId, source.folderId, source.epoch, source.remoteId, source.emailId, Number(source.present),
      source.providerFlags ? JSON.stringify(source.providerFlags) : null);
}

export function listMessageSources(accountId: number, emailId: number): MessageSource[] {
  guardAccount(accountId); guardResource('email', emailId);

  const rows = getDatabase().prepare(`SELECT folder_id, epoch, remote_id, present, provider_flags FROM message_sources
    WHERE account_id = ? AND email_id = ? ORDER BY folder_id, epoch, remote_id`).all(accountId, emailId) as
      Array<{ folder_id: string; epoch: string; remote_id: string; present: number; provider_flags: string | null }>;
  return rows.map((r) => ({ accountId, emailId, folderId: r.folder_id, epoch: r.epoch,
    remoteId: r.remote_id, present: r.present === 1, ...(r.provider_flags === null ? {} : { providerFlags: JSON.parse(r.provider_flags) as string[] }) }));
}

const cursorKinds: Record<AccountBackend, FolderCursor['kind']> = {
  [AccountBackend.IMAP]: 'imap',
  [AccountBackend.GMAIL_API]: 'gmail',
  [AccountBackend.MICROSOFT_GRAPH]: 'graph',
};

/**
 * Fetch/parse outside this function. Apply a bounded page of synchronous storage writes
 * inside it. Data, source membership and the next cursor commit in one transaction.
 * Revision 0 means no stored cursor; a competing/replayed page must refetch current state.
 */
export function commitFolderPage<T>(
  accountId: number,
  folderId: string,
  expectedRevision: number,
  nextCursor: FolderCursor,
  applyPage: () => T,
): { revision: number; result: T } {
  guardStorageCapability('sync');
  guardAccount(accountId);

  const cursor = FolderCursorSchema.parse(nextCursor);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    throw new StorageError('Cursor revision must be a nonnegative safe integer', 'INVALID_CURSOR_REVISION');
  }
  if (Object.prototype.toString.call(applyPage) === '[object AsyncFunction]') {
    throw new StorageError('Page writes must be synchronous; fetch before committing', 'ASYNC_SYNC_PAGE');
  }
  const db = getDatabase();
  if (db.inTransaction) throw new StorageError('Page commit requires its own durable transaction', 'NESTED_SYNC_PAGE');
  return db.transaction(() => {
    assertSyncLease(accountId);
    const scope = db.prepare(`SELECT a.backend, a.is_active, f.selected FROM mail_folders f
      JOIN accounts a ON a.id = f.account_id WHERE f.account_id = ? AND f.folder_id = ?`)
      .get(accountId, folderId) as { backend: AccountBackend; is_active: number; selected: number } | undefined;
    if (!scope || !scope.is_active || !scope.selected) {
      throw new StorageError('Account/folder is missing, inactive or unselected', 'SYNC_SCOPE_UNAVAILABLE');
    }
    if (cursorKinds[scope.backend] !== cursor.kind) {
      throw new StorageError('Cursor kind does not match the account backend', 'CURSOR_BACKEND_MISMATCH');
    }
    const old = getFolderCursor(accountId, folderId);
    if ((old?.revision ?? 0) !== expectedRevision) {
      throw new StorageError('Cursor changed since this page was fetched', 'CURSOR_CONFLICT');
    }
    const result = applyPage();
    if (result !== null && (typeof result === 'object' || typeof result === 'function') && 'then' in result) {
      throw new StorageError('Page writes returned a promise; transaction rolled back', 'ASYNC_SYNC_PAGE');
    }
    const revision = expectedRevision + 1;
    assertSyncLease(accountId);
    if (!Number.isSafeInteger(revision)) throw new StorageError('Cursor revision exhausted', 'INVALID_CURSOR_REVISION');
    db.prepare(`INSERT INTO sync_cursors (account_id, folder_id, kind, cursor_json, revision)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(account_id, folder_id) DO UPDATE SET
      kind = excluded.kind, cursor_json = excluded.cursor_json, revision = excluded.revision,
      updated_at = datetime('now')`)
      .run(accountId, folderId, cursor.kind, JSON.stringify(cursor), revision);
    return { revision, result };
  }).immediate();
}
