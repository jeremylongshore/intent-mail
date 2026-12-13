import { searchArchivePage } from '../../search/archive-search.js';
import { deleteArchiveSearch, getArchiveSearch, listArchiveSearches, saveArchiveSearch } from '../../search/saved-searches.js';
import { labelMailJson } from '../../security/untrusted-content.js';
import { initEmailConnector } from '../../agents/email-connector.js';
import { withConnectorAccess } from '../../security/connector-session.js';
import type { ArchiveConnectorOptions } from '../../agents/archive-connector.js';

type SavedSearchOptions = ArchiveConnectorOptions & { accountId?: number };
function emit(value: unknown): void { console.log(labelMailJson(JSON.stringify(value))); }

export async function saveSearchCommand(name: string, query: string, options: SavedSearchOptions = {}): Promise<void> {
  const connector = await initEmailConnector(options);
  await withConnectorAccess(connector, ['read'], () => emit({ schemaVersion: 1,
    savedSearch: saveArchiveSearch(name, query, options.accountId) }));
}

export async function listSavedSearchesCommand(options: SavedSearchOptions = {}): Promise<void> {
  const connector = await initEmailConnector(options);
  await withConnectorAccess(connector, ['read'], () => emit({ schemaVersion: 1,
    savedSearches: listArchiveSearches(options.accountId) }));
}

export async function runSavedSearchCommand(name: string, options: SavedSearchOptions & { cursor?: string; limit?: number } = {}): Promise<void> {
  const connector = await initEmailConnector(options);
  await withConnectorAccess(connector, ['read'], () => {
    const savedSearch = getArchiveSearch(name, options.accountId);
    const page = searchArchivePage(options.cursor
      ? { accountId: savedSearch.accountId, cursor: options.cursor, limit: options.limit }
      : { accountId: savedSearch.accountId, query: savedSearch.query, limit: options.limit });
    emit({ schemaVersion: 1, savedSearch: { name: savedSearch.name, accountId: savedSearch.accountId }, page });
  });
}

export async function deleteSavedSearchCommand(name: string, options: SavedSearchOptions = {}): Promise<void> {
  const connector = await initEmailConnector(options);
  await withConnectorAccess(connector, ['read'], () => {
    if (!deleteArchiveSearch(name, options.accountId)) throw new Error('Saved search is unavailable');
    emit({ schemaVersion: 1, deleted: true });
  });
}
