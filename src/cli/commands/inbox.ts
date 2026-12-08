import { initEmailConnector } from '../../agents/email-connector.js';
import { withConnectorAccess } from '../../security/connector-session.js';
import type { ArchiveConnectorOptions } from '../../agents/archive-connector.js';

export async function runInboxCommand(options: ArchiveConnectorOptions & { json?: boolean } = {}): Promise<void> {
  const connector = await initEmailConnector(options);
  if (options.json) {
    const emails = await connector.getEmails('INBOX', 50);
    await withConnectorAccess(connector, ['read'], () => console.log(JSON.stringify({ emails })));
    return;
  }
  const { initializeAdapters, detectBestTarget } = await import('../../adapters/index.js');
  const registry = await initializeAdapters();
  registry.setActive(detectBestTarget());
  const adapter = registry.active();
  if (!adapter) throw new Error('No suitable platform adapter found');
  await withConnectorAccess(connector, ['read'], async () => { await adapter.initialize(); await adapter.render(connector); });
}
