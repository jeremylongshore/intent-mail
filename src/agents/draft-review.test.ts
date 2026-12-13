import { describe, expect, it } from 'vitest';
import { createDraftReviewSnapshot, draftReviewDigest, matchesDraftReview } from './draft-review.js';
import type { EmailDraft } from './email-connector.js';

const draft: EmailDraft = {
  from: 'owner@example.test', to: [{ email: 'recipient@example.test', name: 'Recipient' }],
  cc: [{ email: 'copy@example.test' }], bcc: [{ email: 'blind@example.test' }],
  subject: 'Résumé — 東京', body: 'Synthetic reply', bodyHtml: '<p>Synthetic reply</p>',
  replyToMessageId: '<parent@example.test>', threadId: 'thread-fixture',
  attachments: [{ id: 'part-1', filename: 'fixture.txt', mimeType: 'text/plain', size: 9, content: 'c3ludGhldGlj' }],
};

describe('immutable draft review snapshots', () => {
  it('covers every reviewed field and attachment bytes while retaining only a digest', () => {
    const snapshot = createDraftReviewSnapshot(draft, 3);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(snapshot.version).toBe(3);
    expect(snapshot.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(snapshot)).not.toContain(draft.body);
    expect(matchesDraftReview(draft, snapshot)).toBe(true);
    const edits: EmailDraft[] = [
      { ...draft, from: 'alias@example.test' }, { ...draft, to: [{ email: 'other@example.test', name: 'Recipient' }] },
      { ...draft, to: [{ email: 'recipient@example.test', name: 'Other recipient' }] },
      { ...draft, cc: [] }, { ...draft, cc: [{ email: 'other@example.test' }] },
      { ...draft, bcc: [] }, { ...draft, bcc: [{ email: 'other@example.test' }] }, { ...draft, subject: 'Edited' },
      { ...draft, body: 'Edited' }, { ...draft, bodyHtml: '<p>Edited</p>' },
      { ...draft, replyToMessageId: '<other@example.test>' }, { ...draft, threadId: 'other-thread' },
      { ...draft, attachments: [{ ...draft.attachments![0]!, content: 'ZWRpdGVk' }] },
      { ...draft, attachments: [{ ...draft.attachments![0]!, filename: 'other.txt' }] },
      { ...draft, attachments: [{ ...draft.attachments![0]!, mimeType: 'application/octet-stream' }] },
      { ...draft, attachments: [{ ...draft.attachments![0]!, size: 10 }] },
      { ...draft, attachments: [{ ...draft.attachments![0]!, id: 'part-2' }] },
    ];
    for (const changed of edits) expect(matchesDraftReview(changed, snapshot)).toBe(false);
  });

  it('supports simultaneous edit detection and rejects invalid version numbers', async () => {
    const snapshot = createDraftReviewSnapshot(draft, 1);
    const [first, second] = await Promise.all([
      Promise.resolve({ ...draft, body: 'First concurrent edit' }),
      Promise.resolve({ ...draft, subject: 'Second concurrent edit' }),
    ]);
    expect(draftReviewDigest(first)).not.toBe(draftReviewDigest(second));
    expect(matchesDraftReview(first, snapshot)).toBe(false);
    expect(matchesDraftReview(second, snapshot)).toBe(false);
    expect(() => createDraftReviewSnapshot(draft, 0)).toThrow('positive safe integer');
  });
});
