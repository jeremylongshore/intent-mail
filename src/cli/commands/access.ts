/** Local OS-owner credential administration; deliberately absent from MCP/HTTP. */
import { initDatabase, closeDatabase, getDatabase } from '../../storage/database.js';
import { runMigrations } from '../../storage/migrations.js';
import { issueAccessGrant, listAccessGrants, revokeAccessGrant, type Capability } from '../../security/access.js';
import { writeAccessTokenFile } from '../../security/credential-file.js';

async function administer<T>(operation: () => T): Promise<T> {
  await initDatabase();
  try { runMigrations(); return operation(); }
  finally { closeDatabase(); }
}
export async function issueCredential(options: { label: string; accounts: string; capabilities?: string; days?: string; file: string }): Promise<void> {
  const days = options.days === undefined ? 90 : Number(options.days);
  if (!Number.isSafeInteger(days) || days < 1 || days > 365) throw new Error('Days must be an integer from 1 to 365');
  // Empty accounts is only accepted for the explicit account-registration grant.
  const accounts = options.accounts === '' ? [] : options.accounts.split(',').map(s => /^\d+$/.test(s) ? Number(s) : NaN);
  const caps = options.capabilities?.split(',') as Capability[] | undefined;
  const grant = await administer(() => getDatabase().transaction(() => {
    const result = issueAccessGrant({ label: options.label, accountIds: accounts, capabilities: caps, expiresAt: Date.now() + days * 86_400_000 });
    // A file creation failure rolls back the grant. A later commit failure leaves
    // an unusable file, never an active credential without its intended receipt.
    writeAccessTokenFile(options.file, result.token);
    return result.grant;
  }).immediate());
  console.log(JSON.stringify(grant));
}
export async function listCredentials(): Promise<void> {
  console.log(JSON.stringify(await administer(listAccessGrants)));
}
export async function revokeCredential(id: string): Promise<void> {
  const found = await administer(() => revokeAccessGrant(id));
  if (!found) throw new Error('Credential not found');
  console.log(JSON.stringify({ id, revoked: true }));
}
