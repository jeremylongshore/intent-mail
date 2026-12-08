import { describe, expect, it } from 'vitest';
import { groupMessages, MAX_GROUP_NODES, type GroupNode } from './groups.js';

function node(id: number, extra: Partial<GroupNode> = {}): GroupNode {
  return { id, accountId: 1, messageId: `<${id}@example.invalid>`, signature: `content-${id}`, originalHash: null,
    providerThreadId: null, references: [], forwardHints: [], resentMessageIds: [], warnings: [],
    duplicatesEnabled: true, threadsEnabled: true, ...extra };
}
const copies = () => [node(1), node(2, { messageId: '<1@example.invalid>', signature: 'content-1', accountId: 2 })];

describe('explainable source-preserving display groups', () => {
  it('groups transport-forwarded copies across explicitly selected accounts without changing source records', () => {
    const source = copies().map(n => Object.freeze(n)); const before = JSON.stringify(source);
    const group = groupMessages(source, [1, 2], 1, 'duplicates');
    expect(group.memberIds).toEqual([1, 2]);
    expect(group.links).toEqual([{ from: 1, to: 2, reason: 'message-id-and-content' }]);
    expect(JSON.stringify(source)).toBe(before);
    expect(groupMessages(source, [1, 2], 2, 'duplicates')).toEqual(group);
    expect(groupMessages(source, [1], 1, 'duplicates').memberIds).toEqual([1]);
  });
  it('groups verified identical originals with missing IDs, but never body matches alone', () => {
    const source = [node(1, { messageId: null, originalHash: 'original', signature: 'body' }),
      node(2, { messageId: null, originalHash: 'original', signature: 'body' }),
      node(3, { messageId: null, signature: 'body' }), node(4, { signature: 'body' })];
    expect(groupMessages(source, [1], 1, 'duplicates')).toMatchObject({ memberIds: [1, 2], links: [{ reason: 'identical-original' }] });
    expect(groupMessages(source, [1], 3, 'duplicates').memberIds).toEqual([3]);
    expect(groupMessages(source, [1], 4, 'duplicates').memberIds).toEqual([4]);
  });
  it('retains conflicting Message-IDs and refuses ambiguous ancestry', () => {
    const source = [node(1), node(2, { messageId: '<1@example.invalid>' }), node(3, { references: ['<1@example.invalid>'] })];
    expect(groupMessages(source, [1], 1, 'duplicates')).toMatchObject({ memberIds: [1], warnings: [{ emailId: 1, codes: ['CONFLICTING_MESSAGE_ID'] }] });
    expect(groupMessages(source, [1], 3, 'thread')).toMatchObject({ memberIds: [3], warnings: [{ emailId: 3, codes: ['AMBIGUOUS_REFERENCE'] }] });
  });
  it('does not let invisible copies change counts, warnings, links or group identifiers', () => {
    const source = [node(1), node(2, { references: ['<1@example.invalid>'] })];
    const hidden = [node(3, { accountId: 9, messageId: '<1@example.invalid>', signature: 'conflict' }),
      node(4, { accountId: 9, messageId: '<1@example.invalid>', signature: 'content-1' }),
      node(5, { accountId: 9, references: ['<1@example.invalid>'], warnings: ['PRIVATE_DIAGNOSTIC'] })];
    for (const kind of ['duplicates', 'thread'] as const) {
      expect(groupMessages([...source, ...hidden], [1], 1, kind)).toEqual(groupMessages(source, [1], 1, kind));
      expect(() => groupMessages([...source, ...hidden], [1], 3, kind)).toThrow('GROUP_NOT_FOUND');
      expect(() => groupMessages([...source, ...hidden], [1], 999, kind)).toThrow('GROUP_NOT_FOUND');
    }
    expect(groupMessages([...source, ...hidden], [1, 9], 2, 'thread').warnings).toContainEqual({ emailId: 2, codes: ['AMBIGUOUS_REFERENCE'] });
  });
  it('keeps identical provider thread IDs in different accounts separate', () => {
    const source = [node(1, { providerThreadId: 'conversation' }), node(2, { providerThreadId: 'conversation' }),
      node(3, { providerThreadId: 'conversation', accountId: 2 })];
    expect(groupMessages(source, [1, 2], 1, 'thread')).toMatchObject({ memberIds: [1, 2], links: [{ reason: 'provider-thread' }] });
    expect(groupMessages(source, [1, 2], 3, 'thread').memberIds).toEqual([3]);
  });
  it('connects reference chains and missing-ancestor siblings without subject-only inference', () => {
    const source = [node(1), node(2, { references: ['<1@example.invalid>'] }),
      node(3, { references: ['<1@example.invalid>', '<2@example.invalid>'] }),
      node(4, { references: ['<missing@x>'] }), node(5, { references: ['<missing@x>'] }), node(6)];
    expect(groupMessages(source, [1], 1, 'thread').memberIds).toEqual([1, 2, 3]);
    expect(groupMessages(source, [1], 4, 'thread')).toMatchObject({ memberIds: [4, 5],
      links: [{ from: 4, to: 5, reason: 'shared-reference', reference: '<missing@x>' }] });
    expect(groupMessages(source, [1], 6, 'thread').memberIds).toEqual([6]);
  });
  it('does not use manual forwarding or resent hints as ancestry', () => {
    const source = [node(1), node(2, { forwardHints: ['<1@example.invalid>'], resentMessageIds: ['<1@example.invalid>'] })];
    for (const kind of ['duplicates', 'thread'] as const) expect(groupMessages(source, [1], 1, kind).memberIds).toEqual([1]);
  });
  it('supports reversible duplicate and thread separation, including a disabled first representative', () => {
    const source = [...copies(), node(3, { messageId: '<1@example.invalid>', signature: 'content-1' })];
    const original = groupMessages(source, [1, 2], 1, 'duplicates');
    const separated = source.map(n => ({ ...n, duplicatesEnabled: n.id !== 1 }));
    expect(groupMessages(separated, [1, 2], 1, 'duplicates').memberIds).toEqual([1]);
    expect(groupMessages(separated, [1, 2], 2, 'duplicates').memberIds).toEqual([2, 3]);
    expect(groupMessages(source, [1, 2], 1, 'duplicates')).toEqual(original);
    const threadSeparated = source.map(n => ({ ...n, threadsEnabled: n.id !== 1 }));
    expect(groupMessages(threadSeparated, [1, 2], 1, 'thread').memberIds).toEqual([1]);
    expect(groupMessages(threadSeparated, [1, 2], 2, 'thread').memberIds).toEqual([2, 3]);
    expect(groupMessages(threadSeparated, [1, 2], 1, 'duplicates')).toEqual(original);
  });
  it('does not resurrect a separated ancestor through virtual missing-reference links', () => {
    const source = [node(1, { threadsEnabled: false }), node(2, { references: ['<1@example.invalid>'] }),
      node(3, { references: ['<1@example.invalid>'] })];
    expect(groupMessages(source, [1], 2, 'thread').memberIds).toEqual([2]);
  });
  it('returns a bounded undirected evidence forest for circular or repeated reference paths', () => {
    const source = [node(1, { references: ['<3@example.invalid>', '<1@example.invalid>'] }),
      node(2, { references: ['<1@example.invalid>', '<1@example.invalid>'] }), node(3, { references: ['<2@example.invalid>'] })];
    const result = groupMessages(source, [1], 1, 'thread');
    expect(result.memberIds).toEqual([1, 2, 3]); expect(result.links).toHaveLength(2);
    expect(result.links.every(l => l.from !== l.to)).toBe(true);
    expect(groupMessages([...source].reverse(), [1], 1, 'thread')).toEqual(result);
  });
  it('resolves an ancestry ID to every equivalent source copy without duplicate collapse', () => {
    const source = [...copies(), node(3, { references: ['<1@example.invalid>'] })];
    expect(groupMessages(source, [1, 2], 3, 'thread').memberIds).toEqual([1, 2, 3]);
    expect(groupMessages(source, [1, 2], 3, 'duplicates').memberIds).toEqual([3]);
    const separated = source.map(n => ({ ...n, duplicatesEnabled: false }));
    expect(groupMessages(separated, [1, 2], 3, 'thread')).toMatchObject({ memberIds: [1, 2, 3], warnings: [] });
  });
  it('bounds graph work instead of returning a misleading partial count', () => {
    const source = Array.from({ length: MAX_GROUP_NODES + 1 }, (_, i) => node(i + 1));
    expect(() => groupMessages(source, [1], 1, 'thread')).toThrow('GROUP_LIMIT');
    expect(() => groupMessages([node(1), node(1)], [1], 1, 'thread')).toThrow('GROUP_INVALID');
    expect(() => groupMessages([node(1)], [], 1, 'thread')).toThrow('GROUP_INVALID');
    expect(() => groupMessages([node(1)], [NaN], 1, 'thread')).toThrow('GROUP_INVALID');
    expect(() => groupMessages([node(1, { references: Array(101).fill('<parent@x>') })], [1], 1, 'thread')).toThrow('GROUP_INVALID');
    // Hidden records consume neither visible-node budget nor result metadata.
    expect(groupMessages([node(1), ...source.map(n => ({ ...n, accountId: 2 }))], [1], 1, 'thread').memberIds).toEqual([1]);
  });
});
