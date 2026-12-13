import { describe, expect, it } from 'vitest';
import { decodeMboxrd, encodeMboxrdMessage } from './mbox.js';

describe('mboxrd byte framing', () => {
  it('round-trips From lines, already quoted lines, CRLF and binary MIME bytes', () => {
    const original = Buffer.concat([
      Buffer.from('Subject: synthetic\r\n\r\nFrom first\r\n>From second\r\n>>From third\r\nAttachment: '),
      Buffer.from([0, 255, 128, 13, 10]),
    ]);
    const record = encodeMboxrdMessage(original);
    expect(record.toString('binary')).toContain('\n>From first\r\n>>From second\r\n>>>From third\r\n');
    expect(decodeMboxrd(record)).toEqual([original]);
  });

  it('round-trips multiple messages without changing bytes or escaping the envelope', () => {
    const first = Buffer.from('From body\n'); const second = Buffer.from('Subject: second\n\nbody\n');
    const combined = Buffer.concat([encodeMboxrdMessage(first), encodeMboxrdMessage(second, 'MAILER-DAEMON Fri Jan  2 00:00:00 1970')]);
    expect(decodeMboxrd(combined)).toEqual([first, second]);
    expect(combined.toString().match(/^From MAILER-DAEMON /gm)).toHaveLength(2);
  });

  it('rejects malformed envelope metadata and records without an envelope', () => {
    expect(() => encodeMboxrdMessage(Buffer.from('x'), 'MAILER-DAEMON\nBcc: victim@example.invalid')).toThrow();
    expect(() => decodeMboxrd(Buffer.from('Subject: no separator\n'))).toThrow('missing its envelope');
  });
});
