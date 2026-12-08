import { createHash } from 'node:crypto';
import { simpleParser } from 'mailparser';
import { contentSignature, identification, type Identification } from './evidence.js';

export interface ExtractedEvidence extends Identification { signature: string | null; originalHash: string | null }

/** Uses the same maintained MIME parser as ingestion; no new MIME decoding rules. */
export async function originalEvidence(bytes: Buffer, options: { reconstructed?: boolean; unavailableParts?: boolean } = {}): Promise<ExtractedEvidence> {
  const originalHash = options.reconstructed ? null : createHash('sha256').update(bytes).digest('hex');
  const mail = await simpleParser(bytes, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true, skipTextLinks: true });
  const headers = mail.headerLines.map(h => ({ key: h.key.toLowerCase(), value: h.line.slice(h.line.indexOf(':') + 1).trim() }));
  const identity = identification(headers);
  const signature = options.reconstructed || options.unavailableParts ? null : contentSignature({
    from: mail.from?.value.length ? JSON.stringify(mail.from.value) : '', subject: mail.subject ?? '', date: mail.date?.toISOString() ?? '',
    text: mail.text, html: typeof mail.html === 'string' ? mail.html : undefined,
    // A changed reply destination or ancestry is not a delivery-only difference.
    // Preserve repeated fields; malformed header variants cannot collapse through a parsed last-value view.
    replyHeaders: headers.filter(h => ['reply-to', 'sender', 'references', 'in-reply-to'].includes(h.key))
      .map(h => [h.key, h.value.replace(/\r?\n[\t ]+/g, ' ')] as [string, string])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
    attachments: mail.attachments.map(a => ({ filename: a.filename ?? '', mimeType: a.contentType, size: a.content.length,
      sha256: createHash('sha256').update(a.content).digest('hex'), contentId: a.contentId, disposition: a.contentDisposition })),
  });
  if (options.reconstructed) identity.warnings.push('RECONSTRUCTED_SOURCE');
  if (options.unavailableParts) identity.warnings.push('UNAVAILABLE_PARTS');
  if (signature === null) identity.warnings.push('INCOMPLETE_CONTENT_EVIDENCE');
  return { ...identity, signature, originalHash };
}

/** Legacy normalized rows can establish ancestry, but cannot prove content completeness. */
export function normalizedEvidence(rawHeaders: string | null, references: string | null, inReplyTo: string | null): ExtractedEvidence {
  const headers: Array<{ key: string; value: string }> = [];
  let damaged = false;
  try {
    if (rawHeaders && rawHeaders.length > 65536) throw new Error('bounded headers');
    const raw: unknown = JSON.parse(rawHeaders ?? '{}');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid headers');
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value !== 'string') { damaged = true; continue; }
      const colon = value.indexOf(':');
      headers.push({ key, value: colon >= 0 && value.slice(0, colon).toLowerCase() === key.toLowerCase() ? value.slice(colon + 1).trim() : value });
    }
  } catch { damaged = true; }
  const identity = identification(headers, { references: references ?? undefined, inReplyTo: inReplyTo ?? undefined });
  identity.warnings.push('NORMALIZED_ONLY');
  if (damaged) identity.warnings.push('INVALID_NORMALIZED_HEADERS');
  return { ...identity, signature: null, originalHash: null };
}
