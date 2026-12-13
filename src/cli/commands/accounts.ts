import { listAccounts } from '../../storage/services/account-storage.js';
import { getImapProfile } from '../../storage/services/imap-profile.js';

/** Local owner account inventory: provider capabilities only, never tokens or mail content. */
export function listConfiguredAccounts() {
  return listAccounts(false).map(account => ({ id: account.id, provider: account.provider,
    backend: account.backend, email: account.email, active: account.isActive, capabilities: account.capabilities,
    aliases: account.backend === 'imap' ? getImapProfile(account.id)?.options.aliases ?? [] : [], syncState: account.syncState ?? null }));
}
