import { simpleParser, type AddressObject } from 'mailparser';
import { isDeepStrictEqual } from 'node:util';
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

/** Compare the envelope and MIME content independently of boundary strings and transfer encoding. */
export async function matchesProviderDraft(raw: Buffer, draft: EmailDraft, from: string, parent?: string, references?: string): Promise<boolean> {
  const mail = await simpleParser(raw, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true });
  const addresses = (value?: AddressObject | AddressObject[]) =>
    [value ?? []].flat().flatMap(item => item.value.map(address => [address.address, address.name ?? '']));
  const expected = (value: EmailDraft['to'] = []) => value.map(address => [address.email, address.name ?? '']);
  const fromAddresses = addresses(mail.from);
  const lineEndings = (value: string) => value.replace(/\r\n/g, '\n');
  const fields = mail.headerLines.map(line => line.key.toLowerCase());
  const singular = ['from', 'to', 'cc', 'bcc', 'subject', 'in-reply-to', 'references'];
  if (singular.some(header => fields.filter(key => key === header).length > 1) ||
      fields.some(key => key.startsWith('resent-') || ['sender', 'reply-to'].includes(key))) return false;
  return fromAddresses.length === 1 && fromAddresses[0][0]?.toLowerCase() === from.toLowerCase() &&
    isDeepStrictEqual(addresses(mail.to), expected(draft.to)) &&
    isDeepStrictEqual(addresses(mail.cc), expected(draft.cc)) &&
    isDeepStrictEqual(addresses(mail.bcc), expected(draft.bcc)) &&
    (mail.subject ?? '') === draft.subject && mail.inReplyTo === parent &&
    [mail.references ?? []].flat().join(' ') === (references ?? '') &&
    lineEndings(mail.text ?? '') === lineEndings(draft.body) &&
    lineEndings(mail.html || '') === lineEndings(draft.bodyHtml ?? '') &&
    mail.attachments.length === (draft.attachments?.length ?? 0) &&
    mail.attachments.every((part, index) => {
      const item = draft.attachments![index];
      return item.content !== undefined && part.filename === item.filename && part.cid === item.id &&
        part.contentType === item.mimeType && part.size === item.size && part.content.equals(Buffer.from(item.content, 'base64'));
    });
}
