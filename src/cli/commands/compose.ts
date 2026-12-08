import { createElement } from 'react';
import { initEmailConnector } from '../../agents/email-connector.js';
import { withConnectorAccess } from '../../security/connector-session.js';
import type { ArchiveConnectorOptions } from '../../agents/archive-connector.js';

export async function runComposeCommand(options: ArchiveConnectorOptions & { ai?: boolean } = {}): Promise<void> {
  const connector = await initEmailConnector(options);
  await withConnectorAccess(connector, options.ai ? ['read', 'draft', 'ai'] : ['read', 'draft'], async () => {
    const { render } = await import('ink');
    const { ComposeView } = await import('../tui/ComposeView.js');
    render(createElement(ComposeView, { useAI: options.ai ?? false, connector }));
  });
}
