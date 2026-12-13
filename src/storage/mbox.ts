/** Byte-preserving mboxrd framing for RFC 5322 source messages. */
const SEP = Buffer.from('From ');
const CRLF = Buffer.from('\r\n');
const LF = Buffer.from('\n');

function lines(bytes: Buffer): Buffer[] {
  const result: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0a) { result.push(bytes.subarray(start, i + 1)); start = i + 1; }
  }
  if (start < bytes.length) result.push(bytes.subarray(start));
  return result;
}
function lineContent(line: Buffer): Buffer { return line.length && line[line.length - 1] === 0x0a ? line.subarray(0, -1) : line; }
function isMboxSeparator(line: Buffer): boolean {
  const body = lineContent(line);
  return body.length >= SEP.length && body.subarray(0, SEP.length).equals(SEP);
}
function escapeLine(line: Buffer): Buffer {
  const body = lineContent(line); let cursor = 0;
  while (cursor < body.length && body[cursor] === 0x3e) cursor++;
  if (body.subarray(cursor, cursor + SEP.length).equals(SEP)) return Buffer.concat([Buffer.from('>'), line]);
  return line;
}
function unescapeLine(line: Buffer): Buffer {
  const body = lineContent(line); let cursor = 0;
  while (cursor < body.length && body[cursor] === 0x3e) cursor++;
  if (cursor > 0 && body.subarray(cursor, cursor + SEP.length).equals(SEP)) {
    const prefix = Buffer.from(line.subarray(0, cursor - 1));
    return Buffer.concat([prefix, line.subarray(cursor)]);
  }
  return line;
}

/** Add a deterministic envelope separator and escape every mboxrd separator-like body line. */
export function encodeMboxrdMessage(message: Buffer, envelope = 'MAILER-DAEMON Thu Jan  1 00:00:00 1970'): Buffer {
  if (!envelope.startsWith('MAILER-DAEMON ') || /[\r\n\0]/.test(envelope)) throw new TypeError('Invalid mbox envelope');
  const framed = Buffer.concat([Buffer.from(`From ${envelope}\n`), ...lines(message).map(escapeLine)]);
  return framed.length && framed[framed.length - 1] === 0x0a ? framed : Buffer.concat([framed, LF]);
}

/** Parse mboxrd records and remove exactly one quoting `>` from `>*From ` lines. */
export function decodeMboxrd(bytes: Buffer): Buffer[] {
  const records: Buffer[] = []; let current: Buffer[] | undefined;
  for (const line of lines(bytes)) {
    if (isMboxSeparator(line)) {
      if (current) records.push(Buffer.concat(current));
      current = [];
      continue;
    }
    if (!current) {
      if (lineContent(line).length === 0) continue;
      throw new TypeError('Mbox record is missing its envelope separator');
    }
    current.push(unescapeLine(line));
  }
  if (current) records.push(Buffer.concat(current));
  return records;
}

export const MBOX_CRLF = CRLF;
