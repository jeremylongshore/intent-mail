import sanitizeHtml from 'sanitize-html';

export const MAX_HTML_TEXT_SOURCE = 2 * 1024 * 1024;
const entities: Readonly<Record<string, string>> = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&amp;': '&' };

/** Searchable plain text for a message that has only an HTML body. This is index text, never markup to display. */
export function htmlToSearchText(html: string | undefined): string | undefined {
  if (!html) return undefined;
  // A space before every tag keeps neighbouring table cells from joining into one word.
  const text = sanitizeHtml(html.slice(0, MAX_HTML_TEXT_SOURCE).replace(/</g, ' <'), {
    allowedTags: [], allowedAttributes: {}, nestingLimit: 100,
    nonTextTags: ['head', 'title', 'script', 'style', 'textarea', 'option', 'noscript', 'iframe', 'object', 'template', 'svg', 'math'],
  }).replace(/&(?:lt|gt|quot|amp);/g, entity => entities[entity])
    // Newsletters pad previews with invisible characters that would otherwise split or fill the index.
    .replace(/\u00ad|\u034f|[\u200b-\u200f]|\u2060|\ufeff/g, '').replace(/\s+/g, ' ').trim();
  return text || undefined;
}
