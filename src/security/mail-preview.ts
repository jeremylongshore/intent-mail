import sanitizeHtml from 'sanitize-html';
import { getEmailById } from '../storage/services/email-storage.js';
import { getAttachmentsByEmailId } from '../storage/services/attachment-storage.js';
import { resourceAccount } from './storage-scope.js';
import { requireAccess } from './access.js';
import { attachmentDisplayName, explicitExternalUrl, MAIL_CONTENT_TRUST, terminalText } from './untrusted-content.js';

export const PREVIEW_CSP = "default-src 'none'; script-src 'none'; style-src 'none'; img-src 'none'; connect-src 'none'; font-src 'none'; media-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
export const MAX_PREVIEW_CHARS = 256 * 1024;
const tags = ['p', 'br', 'div', 'span', 'strong', 'b', 'em', 'i', 'u', 's', 'blockquote', 'pre', 'code',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption',
  'h1', 'h2', 'h3', 'h4', 'hr', 'a'];

/** Parse a bounded fragment with an allowlist. No CSS, active URLs, images, forms, SVG or MathML survive. */
export function sanitizeMailHtml(source: string) {
  const truncated = source.length > MAX_PREVIEW_CHARS;
  const links = new Set<string>();
  const html = sanitizeHtml(source.slice(0, MAX_PREVIEW_CHARS), {
    allowedTags: tags, allowedAttributes: {}, allowedSchemes: [], allowProtocolRelative: false,
    nonTextTags: ['script', 'style', 'textarea', 'option', 'noscript', 'iframe', 'object', 'template', 'svg', 'math'],
    nestingLimit: 100,
    transformTags: {
      a: (_name, attributes) => {
        const url = attributes.href ? explicitExternalUrl(attributes.href) : null;
        if (url && links.size < 100) links.add(url);
        return { tagName: 'span', attribs: {} };
      },
    },
  });
  const document = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}"><meta name="referrer" content="no-referrer"></head><body>${html}</body></html>`;
  return { html, document, links: [...links], truncated };
}

/** Authenticated local preview: attachment metadata only, no provider reads or downloads. */
export function mailPreview(emailId: number) {
  requireAccess('read'); const accountId = resourceAccount('email', emailId);
  const email = getEmailById(emailId);
  if (!email) throw new Error('Message unavailable');
  const preview = sanitizeMailHtml(email.bodyHtml ?? '');
  const plain = email.bodyText ?? sanitizeHtml(preview.html, { allowedTags: [], allowedAttributes: {} });
  return { emailId, accountId,
    subject: terminalText(email.subject).slice(0, 2048),
    from: { address: terminalText(email.from.address), name: email.from.name ? terminalText(email.from.name) : undefined },
    text: terminalText(plain.slice(0, MAX_PREVIEW_CHARS)), html: preview.html, document: preview.document,
    externalLinks: preview.links, remoteResources: 'blocked' as const,
    truncated: preview.truncated || plain.length > MAX_PREVIEW_CHARS,
    attachments: getAttachmentsByEmailId(emailId).map(a => ({ id: a.id, displayName: attachmentDisplayName(a.filename, a.id),
      sizeBytes: a.sizeBytes, mimeType: terminalText(a.mimeType).slice(0, 200), content: 'not-loaded' as const })),
    contentTrust: MAIL_CONTENT_TRUST,
  };
}
