import { describe, expect, it } from 'vitest';
import { contentSignature, duplicateKey, identification, MAX_GROUP_BODY, normalizeMessageId, type ContentEvidence } from './evidence.js';

const header = (key: string, value: string) => ({ key, value });
const content: ContentEvidence = { from: 'alice@example.invalid', subject: 'Café', date: '2026-12-08T12:00:00Z',
  text: 'one\r\ntwo', attachments: [{ filename: 'a.bin', mimeType: 'application/octet-stream', size: 4, sha256: 'a'.repeat(64) }] };

describe('bounded message identity evidence', () => {
  it('normalizes equivalent quoted IDs, preserving significant case and quoted characters', () => {
    expect(normalizeMessageId('<"a.b"@example.invalid>')).toBe('<a.b@example.invalid>');
    expect(normalizeMessageId('<"a\\b"@example.invalid>')).toBe('<ab@example.invalid>');
    expect(normalizeMessageId('<"a b"@[127.0.0.1]>')).toBe('<"a b"@[127.0.0.1]>');
    expect(normalizeMessageId('<A@Example.invalid>')).not.toBe(normalizeMessageId('<a@example.invalid>'));
    expect(normalizeMessageId('<"a(b)"@example.invalid>')).toBe('<"a(b)"@example.invalid>');
    for (const value of ['id', '<a@@x>', '<a..b@x>', '<a@x>\r\nInjected: yes', '<á@x>', '<a@x><b@x>', `<${'a'.repeat(999)}@x>`]) {
      expect(normalizeMessageId(value)).toBeNull();
    }
  });
  it('preserves repeated fields as conflicting evidence and never picks a convenient ID', () => {
    for (const value of ['<a@x> <b@x>', '<a@x> garbage', '<a(comment)@x>', '<bad@@x>']) {
      expect(identification([header('Message-ID', value)])).toMatchObject({ messageId: null, warnings: ['INVALID_MESSAGE_ID'] });
    }
    expect(identification([header('Message-ID', '<a@x>'), header('message-id', '<a@x>')]))
      .toMatchObject({ messageId: null, warnings: ['CONFLICTING_MESSAGE_ID_FIELDS'] });
    expect(identification([header('Message-ID', '(comment (nested))\r\n\t<"a"@x> (tail)')]).messageId).toBe('<a@x>');
    expect(identification([header('Message-ID', '<a@x> (unclosed')]).messageId).toBeNull();
    expect(identification([header('Message-ID', '('.repeat(9) + '<a@x>' + ')'.repeat(9))]).messageId).toBeNull();
  });
  it('uses valid References before In-Reply-To, tolerates damaged fragments and suppresses self ancestry', () => {
    expect(identification([header('Message-ID', '<self@x>'), header('References', 'broken <parent@x> <self@x> <parent@x>'),
      header('In-Reply-To', '<ignored@x>')])).toMatchObject({ references: ['<parent@x>'], warnings: ['BROKEN_REFERENCES', 'SELF_REFERENCE'] });
    expect(identification([header('References', 'broken'), header('In-Reply-To', '<first@x> <second@x>')]).references).toEqual(['<first@x>']);
    expect(identification([header('References', 'broken'), header('In-Reply-To', 'also broken')]).warnings).toContain('BROKEN_IN_REPLY_TO');
    expect(identification([], { references: '<fallback@x>', inReplyTo: '<ignored@x>' }).references).toEqual(['<fallback@x>']);
  });
  it('keeps forwarding and resent hints separate from ordinary ancestry', () => {
    expect(identification([header('Message-ID', '<new@x>'), header('X-Original-Message-ID', '<original@x>'),
      header('Resent-Message-ID', '<resent@x>')])).toMatchObject({ messageId: '<new@x>', references: [],
      forwardHints: ['<original@x>'], resentMessageIds: ['<resent@x>'] });
  });
  it('caps raw header and ancestry work, including fallback fields', () => {
    expect(identification([header('Unused', 'x'.repeat(65536))])).toMatchObject({ messageId: null, references: [], warnings: ['HEADER_LIMIT'] });
    expect(identification([], { references: 'x'.repeat(65537) }).warnings).toEqual(['HEADER_LIMIT']);
    const many = Array.from({ length: 101 }, (_, i) => `<id${i}@x>`).join(' ');
    expect(identification([header('References', many)])).toMatchObject({ references: [], warnings: ['MISSING_MESSAGE_ID', 'REFERENCE_LIMIT'] });
  });
});

describe('conservative semantic duplicate evidence', () => {
  it('ignores delivery-only differences while normalizing line endings and Unicode', () => {
    expect(contentSignature({ ...content, subject: 'Cafe\u0301', text: 'one\ntwo', date: '2026-12-08T06:00:00-06:00' })).toBe(contentSignature(content));
    const id = '<message@example.invalid>';
    expect(duplicateKey(id, contentSignature(content))).not.toBe(duplicateKey('<different@example.invalid>', contentSignature(content)));
    expect(duplicateKey(null, contentSignature(content))).toBeNull();
    expect(duplicateKey(id, null)).toBeNull();
  });
  it('distinguishes content, sender, subject, date, attachment bytes and inline mapping', () => {
    const base = contentSignature(content);
    const changes: ContentEvidence[] = [
      { ...content, text: 'one two' }, { ...content, html: '<p>one</p>' }, { ...content, subject: 'Re: Café' },
      { ...content, from: 'bob@example.invalid' }, { ...content, date: '2026-12-09' },
      { ...content, attachments: [{ ...content.attachments![0], sha256: 'b'.repeat(64) }] },
      { ...content, attachments: [{ ...content.attachments![0], contentId: 'different' }] },
      { ...content, attachments: [{ ...content.attachments![0], disposition: 'inline' }] },
    ];
    for (const change of changes) expect(contentSignature(change)).not.toBe(base);
  });
  it('never fabricates completeness for absent attachment data, invalid metadata or oversized bodies', () => {
    const invalid: ContentEvidence[] = [ { ...content, attachments: null }, { ...content, from: '' },
      { ...content, date: 'invalid' }, { ...content, text: 'é'.repeat(MAX_GROUP_BODY / 2 + 1) },
      { ...content, attachments: [{ ...content.attachments![0], sha256: 'not-a-hash' }] },
      { ...content, attachments: [{ ...content.attachments![0], size: -1 }] },
      { ...content, attachments: Array.from({ length: 1001 }, () => content.attachments![0]) },
    ];
    for (const value of invalid) expect(contentSignature(value)).toBeNull();
    expect(contentSignature({ ...content, text: '', attachments: [] })).not.toBeNull();
  });
  it('treats attachment order as irrelevant but preserves multiplicity', () => {
    const a = content.attachments![0]; const b = { ...a, filename: 'b.bin' };
    expect(contentSignature({ ...content, attachments: [a, b] })).toBe(contentSignature({ ...content, attachments: [b, a] }));
    expect(contentSignature({ ...content, attachments: [a, a] })).not.toBe(contentSignature(content));
  });
});
