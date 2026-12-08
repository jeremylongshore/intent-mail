import { createHash } from 'node:crypto';

export const GROUPING_VERSION = 1;
export const MAX_GROUP_BODY = 1024 * 1024;
const MAX_HEADERS = 65536;
const atom = /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+(?:\.[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+)*$/;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Conservative RFC msg-id subset. Case is significant; redundant quoting is not. */
export function normalizeMessageId(value: string): string | null {
  if (value.length > 998 || /[^\x21-\x7e ]/.test(value)) return null;
  const match = value.match(/^<((?:"(?:[^"\\]|\\.)*")|[^<>@\s"]+)@([^<>@\s"]+)>$/);
  if (!match) return null;
  let left = match[1]; const right = match[2];
  if (left.startsWith('"')) {
    const decoded = left.slice(1, -1).replace(/\\(.)/g, '$1');
    left = atom.test(decoded) ? decoded : '"' + decoded.replace(/["\\]/g, '\\$&') + '"';
  } else if (!atom.test(left)) return null;
  if (!atom.test(right) && !/^\[[^[\]\\]+\]$/.test(right)) return null;
  return `<${left}@${right}>`;
}

function withoutComments(value: string): string | null {
  let result = ''; let depth = 0; let quoted = false; let escaped = false; let angle = false;
  for (const character of value) {
    if (escaped) { if (!depth) result += character; escaped = false; continue; }
    if (character === '\\' && (depth || quoted)) { if (!depth) result += character; escaped = true; continue; }
    if (!depth && character === '"') quoted = !quoted;
    if (!depth && !quoted && character === '<') angle = true;
    if (!depth && !quoted && character === '>') angle = false;
    // Strip only surrounding CFWS, never repair a malformed identifier by deleting text inside it.
    if (!quoted && angle && (character === '(' || character === ')')) return null;
    if (!quoted && character === '(') { if (++depth > 8) return null; continue; }
    if (!quoted && character === ')') { if (!depth) return null; depth--; continue; }
    if (!depth) result += character;
  }
  return depth || quoted || escaped ? null : result;
}
function ids(value: string): { values: string[]; damaged: boolean } {
  const clean = withoutComments(value.replace(/\r?\n[\t ]+/g, ' '));
  if (clean === null) return { values: [], damaged: true };
  const matches = [...clean.matchAll(/<(?:[^<>"\r\n]|"(?:[^"\\\r\n]|\\[^\r\n])*")*>/g)];
  const values = matches.flatMap(m => { const id = normalizeMessageId(m[0]); return id ? [id] : []; });
  const remainder = clean.replace(/<(?:[^<>"\r\n]|"(?:[^"\\\r\n]|\\[^\r\n])*")*>/g, '').trim();
  return { values, damaged: !!remainder || values.length !== matches.length };
}
export interface Identification {
  messageId: string | null; references: string[]; forwardHints: string[]; resentMessageIds: string[]; warnings: string[];
}
/** Header lines retain repeated fields; a conflicting Message-ID is never silently selected. */
export function identification(headers: Array<{ key: string; value: string }>, fallback: { references?: string; inReplyTo?: string } = {}): Identification {
  const result: Identification = { messageId: null, references: [], forwardHints: [], resentMessageIds: [], warnings: [] };
  if (headers.reduce((sum, h) => sum + h.key.length + h.value.length, 0) +
      (fallback.references?.length ?? 0) + (fallback.inReplyTo?.length ?? 0) > MAX_HEADERS) {
    result.warnings.push('HEADER_LIMIT'); return result;
  }
  const field = (key: string) => headers.filter(h => h.key.toLowerCase() === key).map(h => h.value);
  const own = field('message-id');
  if (own.length === 1) {
    const parsed = ids(own[0]);
    if (!parsed.damaged && parsed.values.length === 1) result.messageId = parsed.values[0];
    else result.warnings.push('INVALID_MESSAGE_ID');
  } else result.warnings.push(own.length ? 'CONFLICTING_MESSAGE_ID_FIELDS' : 'MISSING_MESSAGE_ID');
  const reference = ids(field('references').join(' ') || fallback.references || '');
  if (reference.damaged) result.warnings.push('BROKEN_REFERENCES');
  const reply = ids(field('in-reply-to').join(' ') || fallback.inReplyTo || '');
  if (!reference.values.length && reply.damaged) result.warnings.push('BROKEN_IN_REPLY_TO');
  const ancestry = reference.values.length ? reference.values : reply.values.slice(0, 1);
  if (ancestry.length > 100) { result.warnings.push('REFERENCE_LIMIT'); return result; }
  result.references = [...new Set(ancestry)].filter(id => {
    if (id !== result.messageId) return true; result.warnings.push('SELF_REFERENCE'); return false;
  });
  result.forwardHints = [...new Set(ids(field('x-original-message-id').join(' ')).values)].slice(0, 20);
  result.resentMessageIds = [...new Set(ids(field('resent-message-id').join(' ')).values)].slice(0, 20);
  return result;
}

export interface ContentEvidence {
  from: string; subject: string; date: string; text?: string; html?: string;
  replyHeaders?: Array<[string, string]>;
  attachments: Array<{ filename: string; mimeType: string; size: number; sha256: string; contentId?: string; disposition?: string }> | null;
}
/** Delivery recipients/aliases and trace headers are intentionally excluded, never discarded. */
export function contentSignature(content: ContentEvidence): string | null {
  if (!content.from || content.attachments === null || content.attachments.length > 1000 ||
      content.attachments.some(a => !Number.isSafeInteger(a.size) || a.size < 0 || !/^[a-f0-9]{64}$/.test(a.sha256)) ||
      [content.text, content.html].some(v => v !== undefined && Buffer.byteLength(v) > MAX_GROUP_BODY)) return null;
  const normalize = (v?: string) => v?.normalize('NFC').replace(/\r\n/g, '\n') ?? null;
  const date = new Date(content.date);
  if (!Number.isFinite(date.getTime())) return null;
  return digest({ version: GROUPING_VERSION, from: content.from, subject: normalize(content.subject), date: date.toISOString(),
    text: normalize(content.text), html: normalize(content.html),
    replyHeaders: content.replyHeaders ?? [], attachments: content.attachments
      .map(a => [a.filename, a.mimeType, a.size, a.sha256, a.contentId ?? null, a.disposition ?? null])
      .sort((a, b) => { const x = JSON.stringify(a); const y = JSON.stringify(b); return x < y ? -1 : x > y ? 1 : 0; }) });
}
export function duplicateKey(messageId: string | null, signature: string | null): string | null {
  return messageId && signature ? digest([GROUPING_VERSION, messageId, signature]) : null;
}
