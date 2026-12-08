import { expect, it } from 'vitest';
import { formatSearchResults } from './search-results.js';
it('fits a maximum public page into a Discord description without dropping any local IDs', () => {
  const hits = Array.from({ length: 100 }, (_, index) => ({ id: Number.MAX_SAFE_INTEGER - index, accountId: 1,
    localRef: '', available: index !== 99, subject: 'long subject '.repeat(100) }));
  const output = formatSearchResults(hits, hit => `ID: ${hit.id} ${hit.subject}`);
  expect(output.length).toBeLessThanOrEqual(4000);
  for (const hit of hits) expect(output.split(`ID: ${hit.id} `)).toHaveLength(2);
  expect(output).toContain('[removed]');
});
