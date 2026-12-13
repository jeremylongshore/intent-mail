import { createHash } from 'node:crypto';
import type { EmailDraft } from './email-connector.js';

export interface DraftReviewSnapshot {
  readonly version: number;
  readonly digest: string;
}

/** Digest every user-visible or delivery-affecting field without retaining message content. */
export function draftReviewDigest(draft: EmailDraft): string {
  const reviewed = {
    from: draft.from ?? null,
    to: draft.to.map(({ email, name }) => [email, name ?? null]),
    cc: (draft.cc ?? []).map(({ email, name }) => [email, name ?? null]),
    bcc: (draft.bcc ?? []).map(({ email, name }) => [email, name ?? null]),
    subject: draft.subject,
    body: draft.body,
    bodyHtml: draft.bodyHtml ?? null,
    replyToMessageId: draft.replyToMessageId ?? null,
    threadId: draft.threadId ?? null,
    attachments: (draft.attachments ?? []).map(({ id, filename, mimeType, size, content }) => ({
      id, filename, mimeType, size, contentSha256: content === undefined ? null : createHash('sha256').update(content).digest('hex'),
    })),
  };
  return createHash('sha256').update(JSON.stringify(reviewed)).digest('hex');
}

/** A review is immutable; any subsequent draft edit produces a different digest. */
export function createDraftReviewSnapshot(draft: EmailDraft, version: number): DraftReviewSnapshot {
  if (!Number.isSafeInteger(version) || version < 1) throw new RangeError('Draft review version must be a positive safe integer');
  return Object.freeze({ version, digest: draftReviewDigest(draft) });
}

export function matchesDraftReview(draft: EmailDraft, snapshot: DraftReviewSnapshot): boolean {
  return draftReviewDigest(draft) === snapshot.digest;
}
