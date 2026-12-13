import { describe, expect, it } from 'vitest';
import { citeSummary } from './citations.js';
import type { Email } from '../types/email.js';

function email(id: number, accountId: number): Email {
  return {
    id, accountId, providerMessageId: `provider-${id}`, threadId: `thread-${accountId}`,
    from: { address: `sender-${id}@example.invalid` }, to: [], subject: `Synthetic subject ${id}`,
    bodyText: `Synthetic private body ${id}`, date: `2026-12-${String(id).padStart(2, '0')}T12:00:00Z`,
    flags: [], labels: ['INBOX'], hasAttachments: false,
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
  };
}

describe('summary claim citations', () => {
  it('links every generated summary claim to metadata-only authorized source references', () => {
    const source = email(4, 7);
    const citations = citeSummary({
      oneLiner: 'A renewal date was proposed.',
      keyPoints: ['The sender proposed January 15.'],
      actionItems: ['Review the proposed date.'],
      sentiment: 'neutral',
      category: 'action-required',
    }, [source]);

    expect(citations.map(item => item.claim)).toEqual([
      'A renewal date was proposed.',
      'The sender proposed January 15.',
      'Review the proposed date.',
      'Sentiment: neutral',
      'Category: action-required',
    ]);
    expect(citations.every(item => item.sources.length === 1)).toBe(true);
    expect(citations.every(item => item.sources[0].emailId === 4 && item.sources[0].accountId === 7)).toBe(true);
    expect(JSON.stringify(citations)).not.toContain(source.bodyText);
  });

  it('keeps the citations of a multi-message answer inside its selected account and complete thread', () => {
    const messages = [email(1, 7), email(2, 7)];
    const citations = citeSummary({
      oneLiner: 'The thread records two proposals.', keyPoints: ['Proposal one.', 'Proposal two.'],
      actionItems: [], sentiment: 'neutral', category: 'other',
    }, messages);

    expect(citations.every(item => item.sources.map(source => source.emailId).join(',') === '1,2')).toBe(true);
    expect(citations.flatMap(item => item.sources).every(source => source.accountId === 7)).toBe(true);
    expect(citeSummary({ oneLiner: 'safe', keyPoints: [], actionItems: [], sentiment: 'neutral', category: 'other' }, [])).toEqual([]);
  });
});
