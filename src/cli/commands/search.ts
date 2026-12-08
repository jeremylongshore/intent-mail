import { createElement } from 'react';
import { initEmailConnector } from '../../agents/email-connector.js';
import { withConnectorAccess } from '../../security/connector-session.js';
import type { ArchiveConnectorOptions } from '../../agents/archive-connector.js';

export async function runSearchCommand(query: string, options: ArchiveConnectorOptions & { json?: boolean } = {}): Promise<void> {
  const connector = await initEmailConnector(options);
  if (options.json) {
    const results = await connector.search({ query, limit: 50 });
    await withConnectorAccess(connector, ['read'], () => console.log(JSON.stringify({ results })));
    return;
  }
  const { render } = await import('ink');
  const { SearchView } = await import('../tui/SearchView.js');
  await withConnectorAccess(connector, ['read'], () => { render(createElement(SearchView, { initialQuery: query, connector })); });
}
