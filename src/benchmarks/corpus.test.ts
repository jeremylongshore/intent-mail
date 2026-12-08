import { describe, expect, it } from 'vitest';
import { simpleParser } from 'mailparser';
import { fixtureMessage, generateMessages, generateChanges, digestRecords, PROFILES } from './corpus.js';
import { CorpusOracle } from './oracle.js';
import { QUERY_JUDGMENTS, JUDGMENT_VERSION } from './queries-v1.js';

describe('synthetic mail corpus', () => {
  it('streams the full 100k standard profile reproducibly and changes when the seed changes', () => {
    const a = digestRecords(generateMessages('standard-proof-v1', PROFILES.standard.messages));
    const b = digestRecords(generateMessages('standard-proof-v1', PROFILES.standard.messages));
    expect(a).toEqual(b); expect(a.count).toBe(100_000);
    expect(digestRecords(generateMessages('different-seed', 100)).sha256)
      .not.toBe(digestRecords(generateMessages('standard-proof-v1', 100)).sha256);
    expect(PROFILES.stress).toEqual({ messages: 1_000_000, changes: 100_000 });
    expect(fixtureMessage('standard-proof-v1', 999_999).accountId).toBe(1);
  }, 60_000);

  it('contains valid MIME, decoded Unicode, attachments, hostile HTML and exact forwarded overlap', async () => {
    const first = fixtureMessage('mime', 0); const forwarded = fixtureMessage('mime', 1);
    expect(first.accountId).not.toBe(forwarded.accountId);
    expect(first.mimeSha256).toBe(forwarded.mimeSha256); expect(first.logicalId).toBe(forwarded.logicalId);
    const parsed = await simpleParser(Buffer.from(first.mimeBase64, 'base64'), { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true });
    expect(parsed.subject).toBe(first.subject); expect(parsed.text).toContain('Résumé, 東京, مرحبا and 📨.');
    expect(parsed.attachments[0].content.toString()).toContain('Synthetic attachment 0');
    expect(parsed.html).toContain('<script>'); expect(parsed.html).toContain('tracker.invalid');
    expect(first.tags).toEqual(expect.arrayContaining(['malicious', 'unicode', 'attachment']));
    expect(new Set([...generateMessages('mime', 100)].map(m => m.provider))).toEqual(new Set(['gmail', 'imap', 'graph']));
  });

  it('catches dropped, duplicated, cross-account and corrupted rows independently of the storage engine', () => {
    const oracle = new CorpusOracle(generateMessages('oracle', 100));
    const actual = [...oracle.snapshot()];
    expect(() => oracle.verify(actual)).not.toThrow();
    expect(() => oracle.verify(actual.slice(1))).toThrow('MISSING_MESSAGE');
    expect(() => oracle.verify([...actual, actual[0]])).toThrow('DUPLICATE_MESSAGE');
    expect(() => oracle.verify(actual, { accountIds: [1] })).toThrow('SCOPE_LEAK');
    expect(() => oracle.verify([...oracle.snapshot({ accountIds: [1], folderIds: ['sent'] })], { accountIds: [1], folderIds: ['sent'] })).not.toThrow();
    expect(() => oracle.verify([{ ...actual[0], mimeSha256: 'changed' }, ...actual.slice(1)])).toThrow('STATE_MISMATCH');
    actual[0].folderIds.push('tampered');
    expect(() => oracle.verify(actual)).toThrow('STATE_MISMATCH');
    expect(() => new CorpusOracle([fixtureMessage('oracle', 0), fixtureMessage('oracle', 0)])).toThrow('Duplicate fixture');
  });

  it('replays all 10k standard changes including appends during crashes, moves and deletes', () => {
    const oracle = new CorpusOracle(generateMessages('history-proof-v1', PROFILES.standard.messages));
    const offline = new Set<number>(); const counts: Record<string, number> = {}; const crashPoints = new Set<string>();
    let offlineAppends = 0;
    for (const event of generateChanges('history-proof-v1', 100_000, 10_000)) {
      counts[event.kind] = (counts[event.kind] ?? 0) + 1;
      if (event.kind === 'crash') { offline.add(event.accountId); crashPoints.add(event.point); }
      if (event.kind === 'restart') offline.delete(event.accountId);
      if (event.kind === 'append' && offline.has(event.message.accountId)) offlineAppends++;
      oracle.apply(event);
    }
    expect(counts).toEqual({ append: 2000, flags: 2000, move: 2000, delete: 1000, checkpoint: 1000, crash: 1000, restart: 1000 });
    expect(offlineAppends).toBe(1000); expect(crashPoints.size).toBe(4); expect(offline.size).toBe(0);
    expect(oracle.appliedChanges).toBe(10_000); expect(oracle.size).toBe(101_000);
    const expected = [...oracle.snapshot()];
    expect(expected.some(row => row.id === 'message-00000000')).toBe(false);
    expect(() => oracle.verify(expected)).not.toThrow();
    expect(() => oracle.verify(expected.slice(1))).toThrow('MISSING_MESSAGE');
    // Judgments exist for both splits; release-only answers must not be empty placeholders.
    for (const query of QUERY_JUDGMENTS) expect(oracle.relevantIds(query).length).toBeGreaterThan(0);
  }, 60_000);

  it('has hand-checkable change semantics and rejects incomplete histories or wrong ownership', () => {
    const oracle = new CorpusOracle(generateMessages('hand', 100));
    oracle.apply({ sequence: 0, kind: 'move', id: 'message-00000001', accountId: 2, from: 'sent', to: 'archive', newProviderId: 'new-imap-uid' });
    expect([...oracle.snapshot()].find(r => r.id === 'message-00000001'))
      .toMatchObject({ providerId: 'new-imap-uid', folderIds: ['archive'] });
    expect(() => oracle.apply({ sequence: 2, kind: 'checkpoint', accountId: 2 })).toThrow('out of order');
    expect(() => oracle.apply({ sequence: 1, kind: 'delete', id: 'message-00000001', accountId: 1 })).toThrow('wrong account');
    oracle.apply({ sequence: 1, kind: 'delete', id: 'message-00000001', accountId: 2 });
    expect(oracle.size).toBe(99);
    expect(() => oracle.verify([{ id: 'not-real', accountId: 1, providerId: '', folderIds: [], flags: [], mimeSha256: '' }])).toThrow('UNEXPECTED_MESSAGE');
  });

  it('versions relevance specifications and keeps development and held-out IDs disjoint', () => {
    expect(JUDGMENT_VERSION).toBe('intentmail-relevance-v1');
    const development = QUERY_JUDGMENTS.filter(q => q.split === 'development');
    const heldOut = QUERY_JUDGMENTS.filter(q => q.split === 'held-out');
    expect(development).toHaveLength(8); expect(heldOut).toHaveLength(4);
    expect(new Set([...development, ...heldOut].map(q => q.id)).size).toBe(12);
    expect(digestRecords(generateMessages('golden-v1', 100)).sha256)
      .toBe('50d45e53f126b02a6eb65bcea0b44114aee2832e247492a222e4cdf5550327b7');
    expect(digestRecords(generateChanges('golden-v1', 100, 100)).sha256)
      .toBe('d721e611da28ab8b0a63bcca791435cee7c01117b29b06e3a05cd7d43c66c4f6');
  });

  it('rejects invalid corpus dimensions instead of generating an accidental stress run', () => {
    expect(() => [...generateMessages('', 100)]).toThrow('seed');
    expect(() => [...generateMessages('seed', 1_000_001)]).toThrow('count');
    expect(() => [...generateChanges('seed', 100, 101)]).toThrow('history size');
  });
});
