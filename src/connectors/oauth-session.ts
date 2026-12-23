/** Durable single-use consent sessions, bound to the initiating credential. */
import { randomBytes, createHash } from 'node:crypto';
import { z } from 'zod';
import { getDatabase } from '../storage/database.js';
import { getMasterKey, encryptToken, decryptToken } from '../storage/token-crypto.js';
import { createAccount, getAccountById, updateTokens } from '../storage/services/account-storage.js';
import { hasAccessContext, requireAccess, requireAccount, AccessDeniedError } from '../security/access.js';
import { OAuthProfileSchema, ConsentError, validateGrantedScopes, type OAuthProvider, type OAuthProfile } from '../security/oauth-consent.js';
import { defaultBackend, EmailProvider, type OAuthTokens } from '../types/account.js';
import { createGmailOAuth, getGmailOAuthConfigFromEnv } from './gmail/oauth.js';
import { createOutlookOAuth, getOutlookOAuthConfigFromEnv } from './outlook/oauth.js';
import { createGmailClient } from './gmail/client.js';
import { createOutlookClient } from './outlook/client.js';
import { startCallbackServer, type CallbackResult } from './gmail/callback-server.js';

export const BeginConsentSchema = z.object({ provider: z.enum(['gmail', 'outlook']).default('gmail'),
  profile: OAuthProfileSchema.default('archive'), accountId: z.number().int().positive().optional(),
  port: z.number().int().min(1).max(65535).default(3000), displayName: z.string().max(120).optional() }).strict();
export interface ConsentSessionResult { sessionId: string; status: string; accountId?: number; profile: OAuthProfile; nextAction?: string }
interface SessionRow { id: string; state_hash: string; principal: string; provider: OAuthProvider; profile: OAuthProfile;
  redirect_uri: string; verifier: string | null; account_id: number | null; display_name: string | null; status: string; expires_at: number; result_account_id: number | null }
const listeners = new Map<string, () => void>();
function principal(): string { return hasAccessContext() ? requireAccess('manage-accounts').id : 'owner'; }
function session(id: string): SessionRow {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new ConsentError('OAUTH_SESSION_INVALID');
  const row = getDatabase().prepare('SELECT * FROM oauth_sessions WHERE id=?').get(id) as SessionRow | undefined;
  if (!row || row.principal !== principal()) throw new ConsentError('OAUTH_SESSION_INVALID');
  if (row.account_id !== null && hasAccessContext()) requireAccount(row.account_id);
  return row;
}
function expireSessions(): void {
  getDatabase().prepare("UPDATE oauth_sessions SET status='expired',verifier=NULL WHERE status IN ('pending','exchanging') AND expires_at<=?").run(Date.now());
}
export function getConsentSession(id: string): ConsentSessionResult {
  expireSessions(); const row = session(id);
  return { sessionId: id, status: row.status, profile: row.profile, accountId: row.result_account_id ?? undefined,
    ...(row.status === 'failed' || row.status === 'expired' ? { nextAction: 'Start a new authorization session' } : {}) };
}
function oauthFor(row: Pick<SessionRow, 'provider' | 'profile' | 'redirect_uri'>) {
  if (row.provider === 'gmail') return createGmailOAuth({ ...getGmailOAuthConfigFromEnv(row.profile), redirectUri: row.redirect_uri });
  return createOutlookOAuth({ ...getOutlookOAuthConfigFromEnv(row.profile), redirectUri: row.redirect_uri });
}
/** Called only by the state-checked listener; also rejects replay at the DB boundary. */
export async function completeConsentCallback(id: string, state: string, result: CallbackResult): Promise<void> {
  const db = getDatabase();
  const row = session(id);
  const hash = createHash('sha256').update(state).digest('hex');
  if (!row.verifier || row.state_hash !== hash || row.expires_at <= Date.now()) throw new ConsentError('OAUTH_SESSION_INVALID');
  // Consume before any provider request. Even failed exchanges require a new flow.
  const claim = db.prepare("UPDATE oauth_sessions SET status='exchanging',verifier=NULL WHERE id=? AND status='pending' AND expires_at>?").run(id, Date.now());
  if (!claim.changes) throw new ConsentError('OAUTH_SESSION_INVALID');
  try {
    if (result.error || !result.code) throw new ConsentError('OAUTH_REAUTHORIZE_REQUIRED');
    const oauth = oauthFor(row);
    const tokens: OAuthTokens = await oauth.getTokensFromCode(result.code, decryptToken(row.verifier));
    if (!tokens.accessToken || !tokens.refreshToken || !(Date.parse(tokens.expiresAt) > Date.now())) throw new ConsentError('OAUTH_REAUTHORIZE_REQUIRED');
    const scopes = validateGrantedScopes(row.provider, row.profile, tokens.grantedScopes);
    principal(); oauth.setCredentials(tokens);
    const profile = row.provider === 'gmail' ? await createGmailClient(oauth as ReturnType<typeof createGmailOAuth>).getUserProfile()
      : await createOutlookClient(oauth as ReturnType<typeof createOutlookOAuth>).getUserProfile();
    const email = z.email().parse(profile.emailAddress);
    db.transaction(() => {
      const current = session(id);
      if (current.status !== 'exchanging' || current.expires_at <= Date.now()) throw new ConsentError('OAUTH_SESSION_INVALID');
      let accountId: number;
      if (row.account_id !== null) {
        const account = getAccountById(row.account_id);
        if (!account?.isActive || account.provider !== row.provider || account.backend !== defaultBackend(row.provider as EmailProvider) || account.email.toLowerCase() !== email.toLowerCase()) throw new AccessDeniedError();
        accountId = account.id; updateTokens({ accountId, tokens });
      } else {
        accountId = createAccount({ provider: row.provider as EmailProvider, email, displayName: row.display_name ?? undefined, tokens }).id;
      }
      db.prepare(`INSERT INTO account_consent(account_id,profile,scopes,status,updated_at) VALUES(?,?,?,'active',?)
        ON CONFLICT(account_id) DO UPDATE SET profile=excluded.profile,scopes=excluded.scopes,status='active',
          revision=account_consent.revision+1,updated_at=excluded.updated_at`).run(accountId, row.profile, JSON.stringify(scopes), Date.now());
      db.prepare("UPDATE oauth_sessions SET status='complete',result_account_id=? WHERE id=?").run(accountId, id);
    }).immediate();
  } catch (error) {
    db.prepare("UPDATE oauth_sessions SET status='failed',verifier=NULL WHERE id=? AND status='exchanging'").run(id);
    throw error;
  }
}
export async function beginConsent(input: z.input<typeof BeginConsentSchema>): Promise<{ sessionId: string; authUrl: string; redirectUri: string; profile: OAuthProfile; expiresAt: number }> {
  const options = BeginConsentSchema.parse(input); const owner = principal(); getMasterKey();
  if (options.accountId !== undefined) {
    const account = getAccountById(options.accountId);
    if (!account?.isActive || account.provider !== options.provider || account.backend !== defaultBackend(options.provider as EmailProvider)) throw new AccessDeniedError();
  }
  expireSessions(); const db = getDatabase();
  db.prepare('DELETE FROM oauth_sessions WHERE expires_at<?').run(Date.now() - 86400000);
  const pending = db.prepare("SELECT count(*) AS n FROM oauth_sessions WHERE status IN ('pending','exchanging') AND principal=?").get(owner) as { n: number };
  if (pending.n >= 4 || listeners.size >= 16) throw new ConsentError('OAUTH_REFRESH_BUSY');
  const id = randomBytes(16).toString('hex'); const state = randomBytes(32).toString('base64url');
  const redirectUri = `http://127.0.0.1:${options.port}/oauth/callback`; const expiresAt = Date.now() + 300000;
  const oauth = oauthFor({ provider: options.provider, profile: options.profile, redirect_uri: redirectUri });
  const auth = oauth.getAuthorizationUrl(state);
  db.prepare(`INSERT INTO oauth_sessions(id,state_hash,principal,provider,profile,redirect_uri,verifier,account_id,display_name,status,expires_at)
    VALUES(?,?,?,?,?,?,?,?,?,'pending',?)`).run(id, createHash('sha256').update(state).digest('hex'), owner, options.provider,
      options.profile, redirectUri, encryptToken(auth.codeVerifier), options.accountId ?? null, options.displayName ?? null, expiresAt);
  try {
    const listener = await startCallbackServer({ port: options.port, state,
      receive: async result => { try { await completeConsentCallback(id, state, result); } finally { listeners.delete(id); } },
      expired: () => { listeners.delete(id); expireSessions(); },
    });
    listeners.set(id, listener.close);
  } catch (error) { db.prepare("UPDATE oauth_sessions SET status='failed',verifier=NULL WHERE id=?").run(id); throw error; }
  return { sessionId: id, authUrl: auth.url, redirectUri, profile: options.profile, expiresAt };
}
export function cancelConsentSession(id: string): void {
  session(id); listeners.get(id)?.(); listeners.delete(id);
  getDatabase().prepare("UPDATE oauth_sessions SET status='expired',verifier=NULL WHERE id=? AND status IN ('pending','exchanging')").run(id);
}

/** Process-local shutdown only; no public tool exposes this lifecycle hook. */
export function shutdownConsentListeners(): void {
  for (const close of listeners.values()) close();
  listeners.clear();
}
