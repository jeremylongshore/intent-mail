/** Bounded shared grammar: NOT/minus > explicit or implicit AND > OR. */
import type { QueryCondition, ParseResult, FieldOperator, HasOperator, IsOperator } from './query-ast.js';
export const QUERY_LIMITS = Object.freeze({ bytes: 8192, tokens: 256, depth: 16, value: 1024 });
type Kind = 'word' | 'quoted' | 'field' | 'and' | 'or' | 'not' | '(' | ')' | 'end';
interface Token { kind: Kind; value: string; position: number; field?: string }
class QuerySyntaxError extends Error {
  constructor(message: string, readonly position: number) { super(message); }
}
const fields = new Set(['from', 'to', 'cc', 'bcc', 'subject', 'label', 'filename', 'in', 'folder']);
const hasValues = new Set(['attachment', 'drive', 'document', 'spreadsheet', 'presentation', 'youtube']);
const isValues = new Set(['read', 'unread', 'starred', 'important', 'snoozed', 'muted']);
function tokenize(input: string): Token[] {
  const tokens: Token[] = []; let pos = 0;
  const fail = (message: string): never => { throw new QuerySyntaxError(message, pos); };
  const quoted = (): string => {
    pos++; let value = '';
    while (pos < input.length && input[pos] !== '"') {
      if (input[pos] === '\\') { pos++; if (pos === input.length) fail('Unterminated escape'); }
      value += input[pos++];
    }
    if (input[pos] !== '"') fail('Unterminated quoted value');
    pos++; return value;
  };
  while (pos < input.length) {
    if (/\s/u.test(input[pos])) { pos++; continue; }
    const start = pos; const character = input[pos];
    if (character === '(' || character === ')') tokens.push({ kind: character, value: character, position: pos++ });
    else if (character === '-') tokens.push({ kind: 'not', value: '-', position: pos++ });
    else if (character === '"') tokens.push({ kind: 'quoted', value: quoted(), position: start });
    else {
      const field = input.slice(pos).match(/^([a-z_]+):/i);
      if (field) {
        pos += field[0].length; let value = '';
        if (input[pos] === '"') value = quoted();
        else while (pos < input.length && !/[\s()]/u.test(input[pos])) value += input[pos++];
        tokens.push({ kind: 'field', field: field[1].toLowerCase(), value, position: start });
      } else {
        let value = '';
        while (pos < input.length && !/[\s()"]/.test(input[pos])) value += input[pos++];
        const keyword = value.toLowerCase();
        tokens.push({ kind: ['and', 'or', 'not'].includes(keyword) ? keyword as Kind : 'word', value, position: start });
      }
    }
    if (tokens.length > QUERY_LIMITS.tokens) fail('Query token budget exceeded');
    const last = tokens[tokens.length - 1];
    if (!last.value || last.value.length > QUERY_LIMITS.value) fail('Query value is empty or too long');
  }
  tokens.push({ kind: 'end', value: '', position: pos }); return tokens;
}
export function parseSize(value: string): number | null {
  const match = /^(\d+(?:\.\d+)?)\s*([kmg])?b?$/i.exec(value);
  if (!match) return null;
  const units: Record<string, number> = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 };
  const bytes = Math.floor(Number(match[1]) * (units[match[2]?.toLowerCase() ?? ''] ?? 1));
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
}
function validDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
/** Date-only values mean UTC midnight; timestamps require an explicit timezone. */
export function parseAbsoluteDate(value: string): string | null {
  if (validDay(value)) return value;
  if (/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value) && validDay(value.slice(0, 10))) {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value);
  if (us) { const iso = `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`; return validDay(iso) ? iso : null; }
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const names = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  const named = /^([a-z]+)\s+(\d{1,2}),?\s+(\d{4})$/i.exec(value);
  if (named) {
    const month = Math.max(months.indexOf(named[1].toLowerCase()), names.indexOf(named[1].toLowerCase()));
    const iso = `${named[3]}-${String(month + 1).padStart(2, '0')}-${named[2].padStart(2, '0')}`;
    return month >= 0 && validDay(iso) ? iso : null;
  }
  return null;
}
/** UTC calendar arithmetic, clamped at month/year boundaries. */
export function parseRelativeDate(value: string, reference = new Date()): string | null {
  const match = /^(\d+)\s*([dwmy])$/i.exec(value);
  if (!match || !Number.isFinite(reference.getTime())) return null;
  const amount = Number(match[1]); if (!Number.isSafeInteger(amount) || amount > 365_000) return null;
  const date = new Date(reference); const unit = match[2].toLowerCase();
  if (unit === 'd' || unit === 'w') date.setUTCDate(date.getUTCDate() - amount * (unit === 'w' ? 7 : 1));
  else {
    const day = date.getUTCDate(); date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() - amount * (unit === 'y' ? 12 : 1));
    const last = new Date(date); last.setUTCMonth(last.getUTCMonth() + 1); last.setUTCDate(0);
    date.setUTCDate(Math.min(day, last.getUTCDate()));
  }
  return Number.isFinite(date.getTime()) && date.getUTCFullYear() >= 0 && date.getUTCFullYear() <= 9999 ? date.toISOString().slice(0, 10) : null;
}
class Parser {
  private pos = 0;
  constructor(private tokens: Token[], private reference: Date) {}
  private current() { return this.tokens[this.pos]; }
  private fail(message: string): never { throw new QuerySyntaxError(message, this.current().position); }
  private primary(depth: number): QueryCondition {
    if (depth > QUERY_LIMITS.depth) this.fail('Query nesting budget exceeded');
    const token = this.current(); this.pos++;
    if (token.kind === 'not') {
      const child = this.primary(depth + 1);
      // Keep negation on the leaf, including dates and sizes; wrap disjunctions.
      return child.type === 'or' ? { type: 'group', conditions: [child], negated: true } : { ...child, negated: !child.negated };
    }
    if (token.kind === '(') {
      const conditions = this.expression(depth + 1);
      if (this.current().kind !== ')') this.fail('Missing closing parenthesis');
      this.pos++; return { type: 'group', conditions, negated: false };
    }
    if (token.kind === 'word' || token.kind === 'quoted') return { type: 'text', value: token.value, exact: token.kind === 'quoted', negated: false };
    if (token.kind !== 'field') { this.pos--; this.fail('Expected a search term'); }
    const field = token.field!; const value = token.value;
    if (fields.has(field)) return { type: 'field', field: field as FieldOperator, value, negated: false };
    if (field === 'has' && hasValues.has(value.toLowerCase())) return { type: 'has', what: value.toLowerCase() as HasOperator, negated: false };
    if (field === 'is' && isValues.has(value.toLowerCase())) return { type: 'is', state: value.toLowerCase() as IsOperator, negated: false };
    if (field === 'larger' || field === 'smaller') {
      const bytes = parseSize(value); if (bytes !== null) return { type: 'size', operator: field, bytes, negated: false };
      throw new QuerySyntaxError('Invalid size value', token.position);
    }
    if (field === 'before' || field === 'after') {
      const date = parseAbsoluteDate(value); if (date) return { type: 'date', operator: field, date, negated: false };
      throw new QuerySyntaxError('Invalid date value', token.position);
    }
    if (field === 'older_than' || field === 'newer_than') {
      const date = parseRelativeDate(value, this.reference); if (date) return { type: 'relative_date', operator: field, date, negated: false };
      throw new QuerySyntaxError('Invalid relative date value', token.position);
    }
    throw new QuerySyntaxError(field === 'has' || field === 'is' ? `Invalid ${field}: value` : 'Unknown query operator', token.position);
  }
  private and(depth: number): QueryCondition[] {
    const terms = [this.primary(depth)];
    while (!['end', ')', 'or'].includes(this.current().kind)) {
      if (this.current().kind === 'and') this.pos++;
      terms.push(this.primary(depth));
    }
    return terms;
  }
  private expression(depth: number): QueryCondition[] {
    const first = this.and(depth); if (this.current().kind !== 'or') return first;
    const pack = (terms: QueryCondition[]): QueryCondition => terms.length === 1 ? terms[0] : { type: 'group', conditions: terms, negated: false };
    const branches = [pack(first)];
    while (this.current().kind === 'or') { this.pos++; branches.push(pack(this.and(depth))); }
    return [{ type: 'or', conditions: branches }];
  }
  parse(): QueryCondition[] {
    if (this.current().kind === 'end') return [];
    const terms = this.expression(0); if (this.current().kind !== 'end') this.fail('Unexpected closing parenthesis');
    return terms;
  }
}
export function parseQuery(query: string, reference = new Date()): ParseResult {
  try {
    const hasControl = (text: string): boolean => Array.from(text).some(character => {
      const code = character.charCodeAt(0);
      return (code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127;
    });
    if (typeof query !== 'string' || Buffer.byteLength(query, 'utf8') > QUERY_LIMITS.bytes || hasControl(query)) throw new QuerySyntaxError('Invalid query or query byte budget exceeded', 0);
    return { success: true, ast: { conditions: new Parser(tokenize(query), reference).parse(), rawQuery: query }, errors: [] };
  } catch (error) {
    if (!(error instanceof QuerySyntaxError)) throw error;
    return { success: false, errors: [{ message: error.message, position: error.position, length: 1 }] };
  }
}
export function validateQuery(query: string) { return parseQuery(query).errors; }
