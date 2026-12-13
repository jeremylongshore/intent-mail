import { initDatabase, closeDatabase } from '../../storage/database.js';
import { runMigrations } from '../../storage/migrations.js';
import { readAccessTokenFile } from '../../security/credential-file.js';
import { withAccessToken, withAccount } from '../../security/access.js';
import { providerSmoke } from '../../sync/provider-smoke.js';

export async function smokeProvider(accountId: number, options: { consentReference: string; receipt: string; maxMessages: string; maxSeconds: string }) {
  const token = readAccessTokenFile(); await initDatabase();
  try {
    runMigrations();
    const receipt = await withAccessToken(token, () => withAccount(accountId, () => providerSmoke({ accountId, receipt: options.receipt,
      consentReference: options.consentReference, maxMessages: Number(options.maxMessages), maxElapsedMs: Number(options.maxSeconds) * 1000 })));
    console.log(JSON.stringify(receipt));
    if (receipt.outcome === 'incomplete') process.exitCode = 2;
  } finally { closeDatabase(); }
}
