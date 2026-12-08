import { describe, expect, it } from 'vitest';
import { fixtureMessage } from '../benchmarks/corpus.js';
import { normalizedEvidence, originalEvidence } from './extract.js';

describe('original MIME grouping evidence', () => {
  it('uses decoded Unicode and attachment bytes without changing the original', async () => {
    const original = Buffer.from(fixtureMessage('grouping', 0).mimeBase64, 'base64'); const before = Buffer.from(original);
    const delivery = Buffer.concat([Buffer.from('Received: by forwarding.example.invalid\r\nDelivered-To: another@example.invalid\r\n'), original]);
    const a = await originalEvidence(original); const b = await originalEvidence(delivery);
    expect(a.signature).not.toBeNull(); expect(a.signature).toBe(b.signature); expect(a.originalHash).not.toBe(b.originalHash);
    expect(original).toEqual(before);
    for (const header of ['Reply-To: different@example.invalid', 'Sender: different@example.invalid', 'References: <different@x>', 'In-Reply-To: <different@x>']) {
      expect((await originalEvidence(Buffer.concat([Buffer.from(header + '\r\n'), original]))).signature).not.toBe(a.signature);
    }
    const unavailable = await originalEvidence(original, { unavailableParts: true });
    expect(unavailable.signature).toBeNull(); expect(unavailable.originalHash).toBe(a.originalHash);
    expect(unavailable.warnings).toContain('UNAVAILABLE_PARTS');
    const reconstructed = await originalEvidence(original, { reconstructed: true });
    expect(reconstructed.signature).toBeNull(); expect(reconstructed.originalHash).toBeNull();
  });
  it('retains repeated Message-ID conflicts from raw MIME and distinguishes manual forwards', async () => {
    const raw = Buffer.from('Message-ID: <one@x>\r\nMessage-ID: <two@x>\r\nReferences: broken <parent@x>\r\n\r\nbody');
    const result = await originalEvidence(raw);
    expect(result.messageId).toBeNull(); expect(result.references).toEqual(['<parent@x>']); expect(result.signature).toBeNull();
    expect(result.warnings).toContain('CONFLICTING_MESSAGE_ID_FIELDS');
    const forward = await originalEvidence(Buffer.from('Message-ID: <new@x>\r\nX-Original-Message-ID: <old@x>\r\n\r\nForwarded message:\r\nMessage-ID: <old@x>'));
    expect(forward.messageId).toBe('<new@x>'); expect(forward.references).toEqual([]); expect(forward.forwardHints).toEqual(['<old@x>']);
  });
  it('accepts both legacy header encodings, with bounded fallback and no invented content hash', () => {
    for (const value of ['<one@x>', 'Message-ID: <one@x>']) {
      expect(normalizedEvidence(JSON.stringify({ 'Message-ID': value }), '<parent@x>', null)).toMatchObject({
        messageId: '<one@x>', references: ['<parent@x>'], signature: null, originalHash: null, warnings: ['NORMALIZED_ONLY'] });
    }
    for (const value of ['null', '[]', 'bad-json', 'x'.repeat(65537), JSON.stringify({ 'Message-ID': 123 })]) {
      expect(normalizedEvidence(value, null, null).warnings).toContain('INVALID_NORMALIZED_HEADERS');
    }
  });
});
