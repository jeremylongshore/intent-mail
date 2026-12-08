import { initReadonlyDatabase, closeDatabase } from '../../storage/database.js';
import { readAccessTokenFile } from '../../security/credential-file.js';
import { withAccessToken } from '../../security/access.js';
import { mailPreview } from '../../security/mail-preview.js';

export async function previewMessage(emailId: number): Promise<void> {
  if (!Number.isSafeInteger(emailId) || emailId < 1) throw new Error('Positive email ID required');
  const token = readAccessTokenFile(); initReadonlyDatabase();
  try { await withAccessToken(token, () => { console.log(JSON.stringify(mailPreview(emailId))); }); }
  finally { closeDatabase(); }
}
