import { setTimeout as delay } from 'node:timers/promises';
import { initDatabase, closeDatabase, getDatabase } from '../../storage/database.js';
import { runMigrations } from '../../storage/migrations.js';
import { withAccessToken } from '../../security/access.js';
import { readAccessTokenFile } from '../../security/credential-file.js';
import { beginConsent, getConsentSession, shutdownConsentListeners, BeginConsentSchema } from '../../connectors/oauth-session.js';
import { consentStatus } from '../../security/oauth-consent.js';
export async function connectAccount(provider: string, options: { profile?: string; account?: string; port?: string; displayName?: string }): Promise<void> {
  const input = BeginConsentSchema.parse({ provider, profile: options.profile, accountId: options.account ? Number(options.account) : undefined,
    port: options.port ? Number(options.port) : undefined, displayName: options.displayName });
  const token = readAccessTokenFile();
  await initDatabase(); runMigrations();
  let stopped = false;
  const stop = () => { stopped = true; shutdownConsentListeners(); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    await withAccessToken(token, async () => {
      const session = await beginConsent(input);
      console.log(JSON.stringify(session)); // Browser URL only: no code, verifier or tokens.
      while (!stopped) {
        const result = getConsentSession(session.sessionId);
        if (result.status !== 'pending' && result.status !== 'exchanging') {
          console.log(JSON.stringify(result));
          if (result.status !== 'complete') throw new Error('Authorization did not complete; start a new session');
          return;
        }
        await delay(200);
      }
      getDatabase().prepare("UPDATE oauth_sessions SET status='expired',verifier=NULL WHERE id=? AND status IN ('pending','exchanging')").run(session.sessionId);
      throw new Error('Authorization cancelled');
    });
  } finally {
    shutdownConsentListeners(); process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); closeDatabase();
  }
}
export async function showConsent(account: string): Promise<void> {
  if (!/^[1-9]\d*$/.test(account) || !Number.isSafeInteger(Number(account))) throw new Error('Invalid account ID');
  await initDatabase();
  try { runMigrations(); console.log(JSON.stringify({ accountId: Number(account), ...consentStatus(Number(account)) })); }
  finally { closeDatabase(); }
}
