/** Ranked suggestions for a keyword query that matched nothing. They never replace or alter the exact result set. */
import { getDatabase } from '../storage/database.js';
import { requireAccess, requireAccount } from '../security/access.js';
import type { ArchiveSearchInput, SearchHit } from './archive-search.js';
import { compileSearch } from './filter-to-sql.js';
import type { QueryCondition } from './query-ast.js';
import { parseQuery } from './query-parser.js';
import { astToSql } from './query-to-sql.js';

export const CLOSEST_LIMIT = 10;
const MAX_TERMS = 16;
const addressFields = ['from', 'to', 'cc', 'bcc'] as const;
type AddressField = typeof addressFields[number];
type Hit = Pick<SearchHit, 'id' | 'accountId' | 'from' | 'subject' | 'snippet' | 'date' | 'hasAttachments'>;
// Common words match most mail and add cost without helping the ranking.
const common = new Set('a an and are as at be by did do for from has have in is it me my of on or our that the their this to was we were what when where who with you your'.split(' '));
const words = (value: string) => (value.match(/[\p{L}\p{N}]+/gu) ?? []).filter(word => !common.has(word.toLowerCase()));
const isAddressField = (field: string): field is AddressField => (addressFields as readonly string[]).includes(field);

function split(conditions: readonly QueryCondition[], terms: string[], names: Array<[AddressField, string]>, kept: QueryCondition[]): void {
  for (const condition of conditions) {
    if (condition.type === 'or' || (condition.type === 'group' && !condition.negated)) {
      // Only groups made entirely of plain words can loosen. Any other Boolean group stays exactly as written.
      const plain = (items: readonly QueryCondition[]): boolean => items.every(item =>
        item.type === 'text' ? !item.negated : item.type === 'or' ? plain(item.conditions) : item.type === 'group' && !item.negated && plain(item.conditions));
      if (plain(condition.conditions)) split(condition.conditions, terms, names, kept); else kept.push(condition);
    } else if (condition.type === 'text' && !condition.negated) terms.push(...words(condition.value));
    else if (condition.type === 'field' && condition.field === 'subject' && !condition.negated) terms.push(...words(condition.value));
    else if (condition.type === 'field' && !condition.negated && isAddressField(condition.field) && !condition.value.includes('@')) names.push([condition.field, condition.value]);
    else kept.push(condition);
  }
}

/** Any word may match, sender names may stand in for addresses, and every other filter still applies. */
export function closestMatches(input: ArchiveSearchInput): Hit[] {
  requireAccess('read'); const account = requireAccount(input.accountId);
  if (input.cursor !== undefined || input.offset) return [];
  const { query, subject, limit, cursor: _cursor, offset: _offset, ...filters } = input;
  const parsed = parseQuery(query ?? '');
  if (!parsed.success || !parsed.ast) return [];
  const terms: string[] = subject ? words(subject) : []; const names: Array<[AddressField, string]> = []; const kept: QueryCondition[] = [];
  split(parsed.ast.conditions, terms, names, kept);
  for (const field of addressFields) {
    const value = filters[field];
    if (value !== undefined && !value.includes('@')) { names.push([field, value]); delete filters[field]; }
  }
  const unique = [...new Set(terms.map(term => term.toLowerCase()))].slice(0, MAX_TERMS);
  if (!unique.length && !names.length) return [];
  const base = compileSearch({ ...filters, accountId: account, limit: 50, offset: 0 });
  const where = [base.whereClause]; const params: unknown[] = [...base.params];
  if (kept.length) { const compiled = astToSql({ conditions: kept, rawQuery: '' }); where.push(`(${compiled.whereClause})`); params.push(...compiled.params); }
  for (const [field, name] of names) {
    const like = `%${name.replace(/[\\%_]/g, '\\$&')}%`; params.push(like);
    where.push(field === 'from' ? "(COALESCE(e.from_name,'') || ' ' || e.from_address) LIKE ? ESCAPE '\\'" : `e.${field}_addresses LIKE ? ESCAPE '\\'`);
  }
  const fts = unique.map(term => `"${term}"`).join(' OR ');
  const rows = getDatabase().prepare(`SELECT e.id,e.from_address,e.from_name,e.subject,substr(COALESCE(e.snippet,e.body_text,''),1,320) AS snippet,e.date,e.has_attachments
    FROM ${fts ? 'emails_fts JOIN emails e ON e.id=emails_fts.rowid' : 'emails e'}
    WHERE ${fts ? 'emails_fts MATCH ? AND ' : ''}${where.join(' AND ')}
    ORDER BY ${fts ? 'bm25(emails_fts,4.0,1.0,3.0,2.0),' : ''}julianday(e.date) DESC,e.id DESC LIMIT ?`)
    .all(...(fts ? [fts] : []), ...params, Math.min(limit ?? CLOSEST_LIMIT, CLOSEST_LIMIT)) as Array<{ id: number; from_address: string;
      from_name: string | null; subject: string; snippet: string; date: string; has_attachments: number }>;
  requireAccess('read'); requireAccount(account);
  return rows.map(row => ({ id: row.id, accountId: account, from: { address: row.from_address, name: row.from_name ?? undefined },
    subject: row.subject, snippet: row.snippet, date: row.date, hasAttachments: !!row.has_attachments }));
}
