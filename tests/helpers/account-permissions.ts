/** Explicit owner approval for synthetic positive-path fixtures only. */
import { tmpdir } from 'node:os';
import { resolve, sep } from 'node:path';
import { getDatabase } from '../../src/storage/database.js';
import { readContentPolicy, writeContentPolicy } from '../../src/security/content-policy.js';
import { consentScopes, type OAuthProfile } from '../../src/security/oauth-consent.js';
export function approveFixtureAccount(accountId: number, profile: OAuthProfile = 'full'): void {
  if (!process.env.INTENTMAIL_DB_PATH || !resolve(process.env.INTENTMAIL_DB_PATH).startsWith(resolve(tmpdir()) + sep)) throw new Error('Synthetic permissions require an isolated temp database');
  writeContentPolicy(accountId, { ...readContentPolicy(accountId), exportsAllowed: true,
    archive: { ownership: 'personal', allowed: true, approvalReference: 'synthetic fixture owner' } });
  const account = getDatabase().prepare('SELECT provider FROM accounts WHERE id=?').get(accountId) as { provider: 'gmail' | 'outlook' | 'imap' };
  if (account.provider !== 'imap') getDatabase().prepare(`INSERT INTO account_consent(account_id,profile,scopes,status,updated_at)
    VALUES(?,?,?,'active',?) ON CONFLICT(account_id) DO UPDATE SET profile=excluded.profile,scopes=excluded.scopes,status='active'`)
    .run(accountId, profile, JSON.stringify(consentScopes(account.provider, profile)), Date.now());
}
