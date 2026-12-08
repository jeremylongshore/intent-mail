/** Provider scopes and consent evidence are independent of application access grants. */
import { z } from 'zod';
import { getDatabase } from '../storage/database.js';
import { isAccountDisconnected } from '../storage/retention-state.js';
import { guardAccount } from './storage-scope.js';
export const OAuthProfileSchema = z.enum(['archive', 'write', 'send', 'full']);
export type OAuthProfile = z.infer<typeof OAuthProfileSchema>;
export type OAuthProvider = 'gmail' | 'outlook';
export class ConsentError extends Error {
  constructor(readonly code: 'OAUTH_REAUTHORIZE_REQUIRED' | 'OAUTH_REFRESH_BUSY' | 'OAUTH_CONSENT_DENIED' | 'OAUTH_SESSION_INVALID' | 'OAUTH_CONFIGURATION') {
    super({ OAUTH_REAUTHORIZE_REQUIRED: 'Account consent needs renewal; run auth connect for this account',
      OAUTH_REFRESH_BUSY: 'Account token refresh is busy; retry shortly', OAUTH_CONSENT_DENIED: 'Account consent does not permit this operation',
      OAUTH_SESSION_INVALID: 'Authorization session is invalid, expired or already used', OAUTH_CONFIGURATION: 'OAuth configuration or provider response is invalid' }[code]);
  }
}
const gmail = 'https://www.googleapis.com/auth/gmail.';
export function consentScopes(provider: OAuthProvider, profile: OAuthProfile = 'archive'): string[] {
  OAuthProfileSchema.parse(profile);
  if (provider === 'gmail') return profile === 'archive' ? [gmail + 'readonly']
    : profile === 'send' ? [gmail + 'readonly', gmail + 'send'] : [gmail + 'modify'];
  return ['offline_access', 'User.Read', ...(profile === 'write' || profile === 'full' ? ['Mail.ReadWrite'] : ['Mail.Read']),
    ...(profile === 'send' || profile === 'full' ? ['Mail.Send'] : [])];
}
function normalize(provider: OAuthProvider, scope: string): string {
  return provider === 'outlook' ? scope.replace(/^https:\/\/graph.microsoft.com\//i, '').toLowerCase() : scope;
}
export function validateGrantedScopes(provider: OAuthProvider, profile: OAuthProfile, scopes: readonly string[] | undefined): string[] {
  if (!scopes?.length) throw new ConsentError('OAUTH_REAUTHORIZE_REQUIRED');
  const granted = [...new Set(scopes.map(s => normalize(provider, s)))].sort();
  const expected = consentScopes(provider, profile).map(s => normalize(provider, s)).filter(s => s !== 'offline_access');
  const identity = ['openid', 'profile', 'email', 'offline_access', 'https://www.googleapis.com/auth/userinfo.email', 'https://www.googleapis.com/auth/userinfo.profile'];
  if (!expected.every(s => granted.includes(s)) || !granted.every(s => expected.includes(s) || identity.includes(s))) throw new ConsentError('OAUTH_REAUTHORIZE_REQUIRED');
  return granted;
}
export interface ConsentRecord { profile: OAuthProfile; scopes: string[]; status: 'active' | 'reauthorize' | 'revoked'; revision: number }
export function readConsent(accountId: number): ConsentRecord | null {
  guardAccount(accountId);
  const row = getDatabase().prepare('SELECT profile,scopes,status,revision FROM account_consent WHERE account_id=?').get(accountId) as
    { profile: string; scopes: string; status: ConsentRecord['status']; revision: number } | undefined;
  if (!row) return null;
  try { return { ...row, profile: OAuthProfileSchema.parse(row.profile), scopes: z.array(z.string()).parse(JSON.parse(row.scopes)) }; }
  catch { throw new ConsentError('OAUTH_REAUTHORIZE_REQUIRED'); }
}
export function requireConsent(accountId: number, operation: 'read' | 'write' | 'send' = 'read'): ConsentRecord {
  const consent = readConsent(accountId);
  if (isAccountDisconnected(accountId)) throw new ConsentError('OAUTH_REAUTHORIZE_REQUIRED');
  if (!consent || consent.status !== 'active') throw new ConsentError('OAUTH_REAUTHORIZE_REQUIRED');
  if (operation !== 'read' && consent.profile !== 'full' && consent.profile !== operation) throw new ConsentError('OAUTH_CONSENT_DENIED');
  return consent;
}
export function consentStatus(accountId: number): { status: string; profile?: OAuthProfile; nextAction?: string } {
  const consent = readConsent(accountId);
  if (!consent || consent.status !== 'active') return { status: consent?.status ?? 'unverified', nextAction: 'auth connect --account', profile: consent?.profile };
  const row = getDatabase().prepare('SELECT token_expires_at FROM accounts WHERE id=?').get(accountId) as { token_expires_at: string | null } | undefined;
  const expiry = Date.parse(row?.token_expires_at ?? '');
  return { status: !Number.isFinite(expiry) || expiry <= Date.now() + 300000 ? 'refresh_due' : 'active', profile: consent.profile };
}
export function isConsentRejection(error: unknown): boolean {
  if (error instanceof ConsentError) return error.code === 'OAUTH_REAUTHORIZE_REQUIRED';
  const e = error as { response?: { data?: { error?: unknown } } } | null;
  return ['invalid_grant', 'interaction_required', 'consent_required'].includes(String(e?.response?.data?.error));
}
