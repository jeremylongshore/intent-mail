/** Revalidation at the actual provider request, including refresh/retry paths. */
import { AccessDeniedError, hasAccessContext, requireAccess, requireAccount } from './access.js';
import { getDatabase, isDatabaseOpen } from '../storage/database.js';
import { requireConsent } from './oauth-consent.js';
import { getMasterKey } from '../storage/token-crypto.js';

function authorizeProviderRequest(provider: 'gmail' | 'outlook', target: string, method = 'GET'): void {
  if (!hasAccessContext()) return; // Trusted internal/owner operations; public handlers require a context.
  const grant = requireAccess();
  const url = new URL(target);
  const verb = method.toUpperCase();
  if (url.protocol !== 'https:' || url.username || url.password) throw new AccessDeniedError();
  const hosts = provider === 'gmail' ? ['gmail.googleapis.com', 'www.googleapis.com', 'oauth2.googleapis.com'] : ['graph.microsoft.com'];
  if (!hosts.includes(url.hostname) || (url.port && url.port !== '443')) throw new AccessDeniedError();
  const path = url.pathname;
  const registration = provider === 'gmail'
    ? (path === '/gmail/v1/users/me/profile' && verb === 'GET') || (['/token', '/oauth2/v4/token'].includes(path) && verb === 'POST')
    : path === '/v1.0/me' && verb === 'GET';
  if (registration && grant.capabilities.includes('manage-accounts')) return;
  const accountId = requireAccount();
  requireConsent(accountId);
  if (provider === 'gmail' && ['/token', '/oauth2/v4/token'].includes(path) && verb === 'POST') {
    requireAccess('read'); return;
  }
  if (verb === 'GET' || verb === 'HEAD') { requireAccess('read'); return; }
  if (provider === 'gmail') {
    if (verb === 'POST' && /^\/gmail\/v1\/users\/[^/]+\/messages\/send$/.test(path)) { requireAccess('send'); requireConsent(accountId, 'send'); return; }
    if (verb === 'POST' && /^\/gmail\/v1\/users\/[^/]+\/(watch|stop)$/.test(path)) { requireAccess('sync'); return; }
    if ((verb === 'POST' && /^\/gmail\/v1\/users\/[^/]+\/messages\/[^/]+\/(modify|trash|untrash)$/.test(path)) ||
        (verb === 'DELETE' && /^\/gmail\/v1\/users\/[^/]+\/messages\/[^/]+$/.test(path))) { requireAccess('write'); requireConsent(accountId, 'write'); return; }
  } else {
    if (verb === 'POST' && path === '/v1.0/me/translateExchangeIds') { requireAccess('read'); requireAccess('sync'); return; }
    if (verb === 'POST' && path === '/v1.0/me/sendMail') { requireAccess('send'); requireConsent(accountId, 'send'); return; }
    if ((['PATCH', 'DELETE'].includes(verb) && /^\/v1\.0\/me\/messages\/[^/]+$/.test(path)) ||
        (verb === 'POST' && /^\/v1\.0\/me\/messages\/[^/]+\/move$/.test(path))) { requireAccess('write'); requireConsent(accountId, 'write'); return; }
  }
  throw new AccessDeniedError();
}

export function guardProviderRequest(provider: 'gmail' | 'outlook', target: string, method = 'GET'): void {
  authorizeProviderRequest(provider, target, method);
  guardArchiveKeyAvailable();
}
export function guardArchiveKeyAvailable(): void {
  // Retained SDK clients must not outlive the archive's key source or rotation.
  if (isDatabaseOpen()) {
    const db = getDatabase();
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='credential_key_state'").get() &&
        db.prepare('SELECT 1 FROM credential_key_state WHERE singleton=1').get()) getMasterKey();
  }
}

export function guardOAuthRequest(): void {
  if (!hasAccessContext()) return;
  const grant = requireAccess();
  if (grant.capabilities.includes('manage-accounts')) return;
  requireAccess('read'); requireConsent(requireAccount());
}
