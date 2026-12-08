/** A database lease and token revision prevent cross-process refresh-token races. */
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { getDatabase } from '../storage/database.js';
import { encryptToken } from '../storage/token-crypto.js';
import { getAccountById } from '../storage/services/account-storage.js';
import { requireConsent, ConsentError, isConsentRejection, validateGrantedScopes } from '../security/oauth-consent.js';
import { guardAccount } from '../security/storage-scope.js';
import type { OAuthTokens } from '../types/account.js';
import { createGmailOAuth, getGmailOAuthConfigFromEnv } from './gmail/oauth.js';
import { createOutlookOAuth, getOutlookOAuthConfigFromEnv } from './outlook/oauth.js';

export async function refreshAccountTokens(accountId: number, rejectedAccessToken?: string): Promise<OAuthTokens> {
  const owner = randomBytes(16).toString('hex'); const stopAt = Date.now() + 30_000;
  const db = getDatabase();
  while (true) {
    if (Date.now() >= stopAt) throw new ConsentError('OAUTH_REFRESH_BUSY');
    // Token bytes, consent and revision must come from the same SQLite snapshot.
    // A peer can otherwise commit between reading the token and its revision,
    // allowing stale credentials to masquerade as the latest version.
    const { consent, account, revision } = db.transaction(() => {
      guardAccount(accountId);
      const consent = requireConsent(accountId);
      const account = getAccountById(accountId, true);
      const row = db.prepare('SELECT token_revision FROM accounts WHERE id=?').get(accountId) as { token_revision: number } | undefined;
      return { consent, account, revision: row?.token_revision };
    }).deferred();
    if (!account?.isActive || !account.tokens) throw new ConsentError('OAUTH_REAUTHORIZE_REQUIRED');
    const current = account.tokens;
    const expiry = Date.parse(current.expiresAt);
    if (Number.isFinite(expiry) && expiry > Date.now() + 300_000 && (!rejectedAccessToken || current.accessToken !== rejectedAccessToken)) return current;
    const acquired = db.prepare(`INSERT INTO oauth_refresh_leases(account_id,owner,expires_at) VALUES(?,?,?)
      ON CONFLICT(account_id) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at
      WHERE oauth_refresh_leases.expires_at<=?`).run(accountId, owner, Date.now() + 45_000, Date.now()).changes === 1;
    if (!acquired) {
      if (Date.now() >= stopAt) throw new ConsentError('OAUTH_REFRESH_BUSY');
      await delay(50); continue;
    }
    try {
      // A peer may have committed between the initial read and acquiring the lease.
      const fresh = db.prepare('SELECT token_revision FROM accounts WHERE id=?').get(accountId) as { token_revision: number };
      if (fresh.token_revision !== revision || requireConsent(accountId).revision !== consent.revision) continue;
      const oauth = account.provider === 'gmail' ? createGmailOAuth(getGmailOAuthConfigFromEnv(consent.profile))
        : account.provider === 'outlook' ? createOutlookOAuth(getOutlookOAuthConfigFromEnv(consent.profile)) : null;
      if (!oauth) throw new ConsentError('OAUTH_CONSENT_DENIED');
      const tokens = await oauth.refreshAccessToken(current.refreshToken);
      if (tokens.grantedScopes) validateGrantedScopes(account.provider as 'gmail' | 'outlook', consent.profile, tokens.grantedScopes);
      if (!tokens.accessToken || !tokens.refreshToken || !(Date.parse(tokens.expiresAt) > Date.now())) throw new ConsentError('OAUTH_REAUTHORIZE_REQUIRED');
      db.transaction(() => {
        guardAccount(accountId);
        if (requireConsent(accountId).revision !== consent.revision) throw new ConsentError('OAUTH_REAUTHORIZE_REQUIRED');
        const lease = db.prepare('SELECT 1 FROM oauth_refresh_leases WHERE account_id=? AND owner=? AND expires_at>?').get(accountId, owner, Date.now());
        if (!lease) throw new ConsentError('OAUTH_REFRESH_BUSY');
        const result = db.prepare(`UPDATE accounts SET access_token=?,refresh_token=?,token_expires_at=?,token_enc_version=1,
          token_revision=token_revision+1,updated_at=datetime('now') WHERE id=? AND token_revision=? AND is_active=1`)
          .run(encryptToken(tokens.accessToken), encryptToken(tokens.refreshToken), tokens.expiresAt, accountId, revision);
        if (result.changes !== 1) throw new ConsentError('OAUTH_REFRESH_BUSY');
      }).immediate();
      return tokens;
    } catch (error) {
      if (isConsentRejection(error)) {
        guardAccount(accountId);
        db.prepare(`UPDATE account_consent SET status='reauthorize',updated_at=? WHERE account_id=? AND revision=?
          AND EXISTS(SELECT 1 FROM accounts WHERE id=? AND token_revision=?)`).run(Date.now(), accountId, consent.revision, accountId, revision);
        throw new ConsentError('OAUTH_REAUTHORIZE_REQUIRED');
      }
      throw error;
    } finally { db.prepare('DELETE FROM oauth_refresh_leases WHERE account_id=? AND owner=?').run(accountId, owner); }
  }
}
