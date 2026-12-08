import type { SearchHit } from '../search/archive-search.js';

/** Keep every ID when a cursor from another client uses a larger page size. */
export function formatSearchResults(hits: SearchHit[], render: (hit: SearchHit, index: number) => string): string {
  const detail = hits.map(render).join('\n\n');
  if (detail.length <= 4000) return detail;
  const width = Math.floor(4000 / hits.length) - 1;
  return hits.map(hit => {
    const prefix = `ID: ${hit.id} `;
    const subject = hit.available ? hit.subject || '(no subject)' : '[removed]';
    const room = Math.max(0, width - prefix.length);
    return prefix + (subject.length > room ? subject.slice(0, Math.max(0, room - 1)) + '…' : subject);
  }).join('\n');
}
