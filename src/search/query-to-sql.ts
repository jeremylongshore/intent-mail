/** Compile each Boolean leaf in place. Caller account scope must wrap the result. */
import type { QueryAST, QueryCondition, FieldCondition } from './query-ast.js';
import { QUERY_LIMITS, parseAbsoluteDate, parseQuery } from './query-parser.js';
export interface SqlConversion { whereClause: string; params: unknown[]; useFts: boolean; ftsQuery?: string }
interface Context { params: unknown[]; fts: string[]; nodes: number }
const like = (value: string) => '%' + value.replace(/[\\%_]/g, '\\$&') + '%';
const negate = (sql: string, negated: boolean) => negated ? `NOT (COALESCE((${sql}), 0))` : sql;
const label = "EXISTS (SELECT 1 FROM json_each(e.labels) l WHERE l.value = ? COLLATE NOCASE)";
function fieldSql(condition: FieldCondition, ctx: Context): string {
  const { field, value } = condition;
  switch (field) {
    case 'from': ctx.params.push(value); return 'e.from_address = ? COLLATE NOCASE';
    case 'to': case 'cc': case 'bcc':
      ctx.params.push(value);
      return `EXISTS (SELECT 1 FROM json_each(e.${field}_addresses) a WHERE json_extract(a.value, '$.address') = ? COLLATE NOCASE)`;
    case 'subject': ctx.params.push(like(value)); return "e.subject LIKE ? ESCAPE '\\'";
    case 'label': ctx.params.push(value); return label;
    case 'filename':
      ctx.params.push(like(value));
      return "EXISTS (SELECT 1 FROM attachments a WHERE a.email_id = e.id AND a.filename LIKE ? ESCAPE '\\')";
    case 'in': case 'folder': {
      if (value.toLowerCase() === 'anywhere') return '1=1';
      // Source membership takes precedence over historical provider label copies.
      const aliases: Record<string, string> = { drafts: 'DRAFT', sent: 'SENT', inbox: 'INBOX', trash: 'TRASH', spam: 'SPAM' };
      const role = value.toLowerCase() === 'drafts' ? 'drafts' : value.toLowerCase();
      ctx.params.push(value, value, role, Object.hasOwn(aliases, value.toLowerCase()) ? aliases[value.toLowerCase()] : value);
      return `(EXISTS (SELECT 1 FROM message_sources s JOIN mail_folders f
        ON f.account_id=s.account_id AND f.folder_id=s.folder_id
        WHERE s.account_id=e.account_id AND s.email_id=e.id AND s.present=1
          AND (f.folder_id = ? COLLATE NOCASE OR f.display_name = ? COLLATE NOCASE OR f.role = ? COLLATE NOCASE))
        OR (NOT EXISTS (SELECT 1 FROM message_sources s WHERE s.account_id=e.account_id AND s.email_id=e.id) AND ${label}))`;
    }
    default: throw new Error('Unsupported query field');
  }
}
function build(condition: QueryCondition, ctx: Context, depth: number): string {
  if (++ctx.nodes > QUERY_LIMITS.tokens || depth > QUERY_LIMITS.depth) throw new Error('Query AST budget exceeded');
  if (!condition || typeof condition !== 'object') throw new Error('Invalid query AST');
  let sql: string;
  switch (condition.type) {
    case 'or': case 'group': {
      if (!Array.isArray(condition.conditions) || !condition.conditions.length) throw new Error('Empty Boolean group');
      sql = '(' + condition.conditions.map(c => build(c, ctx, depth + 1)).join(condition.type === 'or' ? ' OR ' : ' AND ') + ')';
      break;
    }
    case 'field':
      if (typeof condition.value !== 'string' || !condition.value || condition.value.length > QUERY_LIMITS.value) throw new Error('Invalid query value');
      sql = fieldSql(condition, ctx); break;
    case 'text': {
      if (typeof condition.value !== 'string' || !condition.value || condition.value.length > QUERY_LIMITS.value) throw new Error('Invalid text term');
      // FTS5 strings escape embedded quotes by doubling them; backslashes do not escape its grammar.
      const phrase = '"' + condition.value.replace(/"/g, '""') + '"';
      ctx.fts.push(phrase); ctx.params.push(phrase, phrase);
      sql = `(e.id IN (SELECT rowid FROM emails_fts WHERE emails_fts MATCH ?)
        OR (e.id IN (SELECT CAST(email_id AS INTEGER) FROM attachment_text_fts WHERE attachment_text_fts MATCH ?)
          AND EXISTS (SELECT 1 FROM account_content_policy p WHERE p.account_id=e.account_id
            AND json_extract(p.policy, '$.attachmentTextSearch')=1)))`; break;
    }
    case 'has': {
      if (condition.what === 'attachment') { sql = 'e.has_attachments = 1'; break; }
      if (condition.what === 'youtube') {
        ctx.params.push('%youtube.com%', '%youtu.be%'); sql = '(e.body_text LIKE ? OR e.body_text LIKE ?)'; break;
      }
      const types: Record<string, string[]> = {
        drive: ['application/vnd.google-apps.'],
        document: ['application/vnd.google-apps.document', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml'],
        spreadsheet: ['application/vnd.google-apps.spreadsheet', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml'],
        presentation: ['application/vnd.google-apps.presentation', 'application/vnd.ms-powerpoint', 'application/vnd.openxmlformats-officedocument.presentationml'],
      };
      if (!Object.hasOwn(types, condition.what)) throw new Error('Unsupported has query');
      const values = types[condition.what]; ctx.params.push(...values.map(v => v + '%'));
      sql = 'EXISTS (SELECT 1 FROM attachments a WHERE a.email_id=e.id AND (' + values.map(() => 'a.mime_type LIKE ?').join(' OR ') + '))'; break;
    }
    case 'is': {
      if (['read', 'unread', 'starred'].includes(condition.state)) {
        const flag = condition.state === 'starred' ? 'FLAGGED' : 'SEEN';
        sql = `(',' || COALESCE(e.flags, '') || ',') LIKE '%,${flag},%'`;
        if (condition.state === 'unread') sql = `NOT (${sql})`;
      } else if (['important', 'snoozed', 'muted'].includes(condition.state)) {
        ctx.params.push(condition.state.toUpperCase()); sql = label;
      } else throw new Error('Unsupported is query');
      break;
    }
    case 'size':
      if (!['larger', 'smaller'].includes(condition.operator) || !Number.isSafeInteger(condition.bytes) || condition.bytes < 0) throw new Error('Invalid size query');
      ctx.params.push(condition.bytes); sql = `COALESCE(e.size_bytes, 0) ${condition.operator === 'larger' ? '>' : '<'} ?`; break;
    case 'date': case 'relative_date': {
      if (!['before', 'after', 'older_than', 'newer_than'].includes(condition.operator)) throw new Error('Invalid date operator');
      const date = parseAbsoluteDate(condition.date); if (!date) throw new Error('Invalid date query');
      ctx.params.push(date); sql = `julianday(e.date) ${['before', 'older_than'].includes(condition.operator) ? '<' : '>'} julianday(?)`; break;
    }
    default: throw new Error('Unsupported query AST node');
  }
  return negate(sql, condition.type !== 'or' && condition.negated);
}
export function astToSql(ast: QueryAST): SqlConversion {
  if (!ast || !Array.isArray(ast.conditions)) throw new Error('Invalid query AST');
  const ctx: Context = { params: [], fts: [], nodes: 0 };
  const whereClause = ast.conditions.map(c => build(c, ctx, 0)).map(sql => `(${sql})`).join(' AND ');
  return { whereClause, params: ctx.params, useFts: !!ctx.fts.length, ftsQuery: ctx.fts.length ? ctx.fts.join(' AND ') : undefined };
}
export async function queryToSql(query: string): Promise<SqlConversion | null> {
  const parsed = parseQuery(query); return parsed.success && parsed.ast ? astToSql(parsed.ast) : null;
}
