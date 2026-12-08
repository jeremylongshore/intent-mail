import { searchArchivePage } from '../../search/archive-search.js';
import { labelMailJson } from '../../security/untrusted-content.js';
import { createElement } from 'react';
import { initEmailConnector } from '../../agents/email-connector.js';
import { withConnectorAccess } from '../../security/connector-session.js';
import type { ArchiveConnectorOptions } from '../../agents/archive-connector.js';

export async function runSearchCommand(query: string, options: ArchiveConnectorOptions & { json?: boolean; cursor?: string; limit?: number } = {}): Promise<void> {
  if (options.cursor && query) throw new Error('A cursor pins its query; omit the query argument');
  if ((options.cursor || options.limit !== undefined) && !options.json) throw new Error('Pagination options require --json');
  const connector = await initEmailConnector(options);
  if (options.json) {
    await withConnectorAccess(connector, ['read'], () => {
      const page = searchArchivePage(options.cursor ? { cursor: options.cursor, limit: options.limit }
        : { query, limit: options.limit });
      console.log(labelMailJson(JSON.stringify(page)));
    });
    return;
  }
  const { render } = await import('ink');
  const { SearchView } = await import('../tui/SearchView.js');
  await withConnectorAccess(connector, ['read'], () => { render(createElement(SearchView, { initialQuery: query, connector })); });
}
