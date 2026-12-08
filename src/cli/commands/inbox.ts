import { searchArchivePage } from '../../search/archive-search.js';
import { labelMailJson } from '../../security/untrusted-content.js';
import { initEmailConnector } from '../../agents/email-connector.js';
import { withConnectorAccess } from '../../security/connector-session.js';
import type { ArchiveConnectorOptions } from '../../agents/archive-connector.js';

export async function runInboxCommand(options: ArchiveConnectorOptions & { json?: boolean; cursor?: string; limit?: number } = {}): Promise<void> {
  if ((options.cursor || options.limit !== undefined) && !options.json) throw new Error('Pagination options require --json');
  const connector = await initEmailConnector(options);
  if (options.json) {
    await withConnectorAccess(connector, ['read'], () => {
      const page = searchArchivePage(options.cursor ? { cursor: options.cursor, limit: options.limit }
        : { folder: 'INBOX', limit: options.limit });
      console.log(labelMailJson(JSON.stringify(page)));
    });
    return;
  }
  const { initializeAdapters, detectBestTarget } = await import('../../adapters/index.js');
  const registry = await initializeAdapters();
  registry.setActive(detectBestTarget());
  const adapter = registry.active();
  if (!adapter) throw new Error('No suitable platform adapter found');
  await withConnectorAccess(connector, ['read'], async () => { await adapter.initialize(); await adapter.render(connector); });
}
