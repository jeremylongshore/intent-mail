import { requireAccess, requireAccount } from '../security/access.js';
import { getDatabase } from '../storage/database.js';

export interface SavedArchiveSearch {
  name: string;
  accountId: number;
  query: string;
  createdAt: string;
}

function validateName(name: string): string {
  const value = name.trim();
  if (!value || [...value].length > 64 || [...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
    throw new Error('Saved search name must be 1–64 printable characters');
  }
  return value;
}

function validateQuery(query: string): string {
  const value = query.trim();
  if (!value || [...value].length > 500 || value.includes('\0')) throw new Error('Saved search query must be 1–500 characters');
  return value;
}

function row(value: { name: string; account_id: number; query: string; created_at: number }): SavedArchiveSearch {
  return { name: value.name, accountId: value.account_id, query: value.query, createdAt: new Date(value.created_at).toISOString() };
}

/** Persist a query only for the current grant and one explicitly authorized account. */
export function saveArchiveSearch(name: string, query: string, requestedAccountId?: number): SavedArchiveSearch {
  const grant = requireAccess('read');
  const accountId = requireAccount(requestedAccountId);
  const savedName = validateName(name);
  const savedQuery = validateQuery(query);
  const now = Date.now();
  try {
    getDatabase().prepare(`INSERT INTO saved_archive_searches(grant_id,account_id,name,query,created_at)
      VALUES(?,?,?,?,?)`).run(grant.id, accountId, savedName, savedQuery, now);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      throw new Error('Saved search name already exists for this account and credential', { cause: error });
    }
    throw error;
  }
  requireAccess('read'); requireAccount(accountId);
  return { name: savedName, accountId, query: savedQuery, createdAt: new Date(now).toISOString() };
}

export function listArchiveSearches(requestedAccountId?: number): SavedArchiveSearch[] {
  const grant = requireAccess('read');
  const accountId = requireAccount(requestedAccountId);
  const rows = getDatabase().prepare(`SELECT name,account_id,query,created_at FROM saved_archive_searches
    WHERE grant_id=? AND account_id=? ORDER BY name COLLATE NOCASE,name`).all(grant.id, accountId) as
    Array<{ name: string; account_id: number; query: string; created_at: number }>;
  requireAccess('read'); requireAccount(accountId);
  return rows.map(row);
}

export function getArchiveSearch(name: string, requestedAccountId?: number): SavedArchiveSearch {
  const grant = requireAccess('read');
  const accountId = requireAccount(requestedAccountId);
  const savedName = validateName(name);
  const found = getDatabase().prepare(`SELECT name,account_id,query,created_at FROM saved_archive_searches
    WHERE grant_id=? AND account_id=? AND name=?`).get(grant.id, accountId, savedName) as
    { name: string; account_id: number; query: string; created_at: number } | undefined;
  requireAccess('read'); requireAccount(accountId);
  if (!found) throw new Error('Saved search is unavailable');
  return row(found);
}

export function deleteArchiveSearch(name: string, requestedAccountId?: number): boolean {
  const grant = requireAccess('read');
  const accountId = requireAccount(requestedAccountId);
  const savedName = validateName(name);
  const result = getDatabase().prepare(`DELETE FROM saved_archive_searches WHERE grant_id=? AND account_id=? AND name=?`)
    .run(grant.id, accountId, savedName);
  requireAccess('read'); requireAccount(accountId);
  return result.changes > 0;
}
