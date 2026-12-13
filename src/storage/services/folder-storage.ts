import { requireAccess, requireAccount } from '../../security/access.js';
import { getDatabase } from '../database.js';

export interface ArchiveFolder { id: string; name: string; role: string | null }

/** List folders already observed locally; this never contacts the provider. */
export function listArchiveFolders(accountId: number): ArchiveFolder[] {
  requireAccess('read');
  const scopedAccountId = requireAccount(accountId);
  const folders = getDatabase().prepare(`SELECT folder_id AS id, display_name AS name, role FROM mail_folders
    WHERE account_id=? AND selected=1 ORDER BY display_name COLLATE NOCASE, folder_id`).all(scopedAccountId) as ArchiveFolder[];
  requireAccess('read'); requireAccount(scopedAccountId);
  return folders;
}
