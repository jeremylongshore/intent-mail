/** One contract for textual Boolean queries and structured filters. */
import { EmailSearchFiltersSchema, type EmailSearchFilters } from '../types/email.js';
import type { QueryCondition, FieldOperator } from './query-ast.js';
import { parseAbsoluteDate, parseQuery } from './query-parser.js';
import { astToSql } from './query-to-sql.js';
export function compileSearch(input: EmailSearchFilters) {
  const filters = EmailSearchFiltersSchema.parse(input);
  const parsed = parseQuery(filters.query ?? '');
  if (!parsed.success || !parsed.ast) throw Object.assign(new Error('Invalid search query'), { code: 'INVALID_QUERY', errors: parsed.errors });
  const conditions: QueryCondition[] = [...parsed.ast.conditions];
  for (const key of ['from', 'to', 'cc', 'bcc', 'subject', 'folder'] as const) {
    if (filters[key] !== undefined) conditions.push({ type: 'field', field: key as FieldOperator, value: filters[key]!, negated: false });
  }
  for (const [values, negated] of [[filters.labels, false], [filters.excludeLabels, true]] as const) {
    for (const value of values ?? []) conditions.push({ type: 'field', field: 'label', value, negated });
  }
  if (filters.hasAttachments !== undefined) conditions.push({ type: 'has', what: 'attachment', negated: !filters.hasAttachments });
  let compiled: ReturnType<typeof astToSql>;
  try { compiled = astToSql({ conditions, rawQuery: filters.query ?? '' }); }
  catch { throw Object.assign(new Error('Invalid or over-budget search query'), { code: 'INVALID_QUERY' }); }
  const sql = [compiled.whereClause || '1=1']; const params = compiled.params;
  if (filters.accountId !== undefined) { sql.unshift('e.account_id = ?'); params.unshift(filters.accountId); }
  for (const [flags, negated] of [[filters.flags, false], [filters.excludeFlags, true]] as const) {
    for (const flag of flags ?? []) { sql.push(`(',' || COALESCE(e.flags, '') || ',') ${negated ? 'NOT LIKE' : 'LIKE'} ?`); params.push(`%,${flag},%`); }
  }
  if (filters.threadId !== undefined) { sql.push('e.thread_id = ?'); params.push(filters.threadId); }
  for (const [date, operator] of [[filters.dateFrom, '>='], [filters.dateTo, '<=']] as const) {
    if (date !== undefined) {
      const parsedDate = parseAbsoluteDate(date); if (!parsedDate) throw Object.assign(new Error('Invalid date filter; use a calendar date or timezone-qualified ISO timestamp'), { code: 'INVALID_QUERY' });
      sql.push(`julianday(e.date) ${operator} julianday(?)`); params.push(parsedDate);
    }
  }
  return { filters, whereClause: sql.map(part => `(${part})`).join(' AND '), params };
}
