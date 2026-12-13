import { describe, it, expect } from 'vitest';
import { changes, oracle } from '../../tests/qualification/corpus.js';

describe('shared synthetic provider contract', () => {
  it('uses a stable event corpus and provider-specific source-history oracle', () => {
    expect(changes(10000)).toHaveLength(10000);
    expect(changes(10000)).toEqual(changes(10000));
    expect(() => changes(99)).toThrow();
    expect(oracle('gmail', 10000, 2).normalized.size).toBe(8000);
    expect(oracle('graph', 10000, 2).sources.size).toBe(8500);
    expect(oracle('imap', 10000, 2).sources.size).toBe(9000);
    expect(oracle('imap', 10000, 2).memberships.size).toBe(7500);
  });
});
