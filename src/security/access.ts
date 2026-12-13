/**
 * Shared authorization primitives. Issuance/revocation are local administrator
 * operations, never MCP/HTTP tools. No bearer secret is persisted in the DB.
 * Request contexts retain only a hash and re-read grants at each boundary.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import { getDatabase } from '../storage/database.js';
import { requireClientDisclosure, requireExportPolicy, type ClientAudience } from './content-policy.js';

export const CAPABILITIES = ['read', 'draft', 'write', 'send', 'sync', 'export', 'ai', 'contexts', 'manage-accounts', 'manage-rules', 'purge'] as const;
export type Capability = typeof CAPABILITIES[number];
export interface AccessGrant {
  readonly id: string;
  readonly label: string;
  readonly capabilities: readonly Capability[];
  readonly accountIds: readonly number[];
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly revokedAt: number | null;
}
interface GrantRow {
  id: string; label: string; token_hash: string; capabilities: string;
  created_at: number; expires_at: number; revoked_at: number | null;
}
interface RequestAccess { readonly hash: string; readonly accountId?: number; readonly accountIds?: readonly number[]; readonly audience: ClientAudience }
const requests = new AsyncLocalStorage<RequestAccess>();
const TOKEN_PATTERN = /^im1_[A-Za-z0-9_-]{43}$/;
const DAY = 86_400_000;

export class AccessDeniedError extends Error {
  readonly code = 'ACCESS_DENIED';
  constructor() { super('Access denied'); this.name = 'AccessDeniedError'; }
}
function deny(): never { throw new AccessDeniedError(); }
function positiveId(value: unknown): value is number { return Number.isSafeInteger(value) && (value as number) > 0; }
function tokenHash(token: unknown): string {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) deny();
  return createHash('sha256').update(token).digest('hex');
}
function capabilities(value: unknown): value is Capability[] {
  return Array.isArray(value) && value.length > 0 && value.every(c => CAPABILITIES.includes(c)) && new Set(value).size === value.length;
}
function readGrant(row: GrantRow): AccessGrant {
  let caps: unknown;
  try { caps = JSON.parse(row.capabilities); } catch { return deny(); }
  if (!capabilities(caps)) deny();
  const accounts = getDatabase().prepare('SELECT account_id FROM access_grant_accounts WHERE grant_id = ? ORDER BY account_id').all(row.id) as { account_id: number }[];
  if (!accounts.every(a => positiveId(a.account_id))) deny();
  return Object.freeze({ id: row.id, label: row.label,
    capabilities: Object.freeze(caps), accountIds: Object.freeze(accounts.map(a => a.account_id)),
    createdAt: row.created_at, expiresAt: row.expires_at, revokedAt: row.revoked_at });
}
function lookup(hash: string): AccessGrant {
  const row = getDatabase().prepare('SELECT * FROM access_grants WHERE token_hash = ?').get(hash) as GrantRow | undefined;
  if (!row || row.revoked_at !== null || !Number.isSafeInteger(row.expires_at) || row.expires_at <= Date.now()) deny();
  return readGrant(row);
}

/** Local OS-owner administration. Call only from a private trusted CLI. */
export function issueAccessGrant(input: {
  label: string; accountIds: number[]; capabilities?: Capability[]; expiresAt?: number;
}): { token: string; grant: AccessGrant } {
  const caps = input.capabilities ?? ['read'];
  const now = Date.now();
  const expiresAt = input.expiresAt ?? now + 90 * DAY;
  if (typeof input.label !== 'string' || !input.label.trim() || input.label.length > 120 || [...input.label].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) throw new Error('A printable credential label of 1–120 characters is required');
  if (!capabilities(caps)) throw new Error('Explicit, distinct supported capabilities are required');
  if (!Array.isArray(input.accountIds) || !input.accountIds.every(positiveId) || new Set(input.accountIds).size !== input.accountIds.length) throw new Error('Explicit, distinct positive account IDs are required');
  if (!input.accountIds.length && !caps.every(c => c === 'manage-accounts')) throw new Error('At least one account is required for mailbox capabilities');
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + 366 * DAY) throw new Error('Expiry must be within the next 366 days');
  const db = getDatabase();
  return db.transaction(() => {
    for (const id of input.accountIds) {
      if (!db.prepare('SELECT id FROM accounts WHERE id = ? AND is_active = 1').get(id)) throw new Error('Account is unavailable');
    }
    const id = randomBytes(16).toString('hex');
    const token = `im1_${randomBytes(32).toString('base64url')}`;
    const hash = tokenHash(token);
    db.prepare('INSERT INTO access_grants (id, token_hash, label, capabilities, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, hash, input.label, JSON.stringify(caps), now, expiresAt);
    const add = db.prepare('INSERT INTO access_grant_accounts (grant_id, account_id) VALUES (?, ?)');
    for (const account of input.accountIds) add.run(id, account);
    return { token, grant: lookup(hash) };
  }).immediate();
}

/** Local admin metadata only; hashes and bearer tokens are never returned. */
export function listAccessGrants(): AccessGrant[] {
  return (getDatabase().prepare('SELECT * FROM access_grants ORDER BY created_at, id').all() as GrantRow[]).map(readGrant);
}
/** Idempotent; a revoked grant cannot be restored using this API. */
export function revokeAccessGrant(id: string): boolean {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('Invalid credential ID');
  return getDatabase().prepare('UPDATE access_grants SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?').run(Date.now(), id).changes > 0;
}

/** Transport boundary: never accept a caller-supplied capability snapshot. */
export async function withAccessToken<T>(token: string, operation: () => Promise<T> | T, requestedAudience?: ClientAudience): Promise<T> {
  const audience = requestedAudience ?? requests.getStore()?.audience ?? 'local';
  const hash = tokenHash(token);
  lookup(hash);
  return requests.run(Object.freeze({ hash, audience }), async () => {
    requireAccess();
    const result = await operation();
    requireAccess(); // Revocation while awaiting a provider must suppress the response.
    return result;
  });
}
/** Revalidate immediately before protected reads, exports and provider effects. */
export function requireAccess(...required: Capability[]): AccessGrant {
  const context = requests.getStore();
  if (!context) deny();
  const grant = lookup(context.hash);
  if (!required.every(c => grant.capabilities.includes(c))) deny();
  if (context.accountId !== undefined && !grant.accountIds.includes(context.accountId)) deny();
  if (context.accountIds !== undefined && !context.accountIds.every(id => grant.accountIds.includes(id))) deny();
  const scope = context.accountId !== undefined ? [context.accountId] : context.accountIds ?? grant.accountIds;
  if (required.includes('export')) requireExportPolicy(scope);
  requireClientDisclosure(scope, context.audience);
  return grant;
}
export function hasAccessContext(): boolean { return requests.getStore() !== undefined; }

/** Discovery respects an existing narrowed account context too. */
export function visibleAccountIds(): readonly number[] {
  const grant = requireAccess('read');
  const context = requests.getStore()!;
  if (context.accountId !== undefined) return [requireAccount(context.accountId)];
  return context.accountIds ?? grant.accountIds;
}

/** Ambiguous multi-account requests must select an account, never fall back to all. */
export function requireAccount(requested?: number): number {
  const grant = requireAccess();
  const context = requests.getStore()!;
  const selected = context.accountId;
  const fallback = context.accountIds ?? grant.accountIds;
  const id = requested ?? selected ?? (fallback.length === 1 ? fallback[0] : undefined);
  if (!positiveId(id) || !grant.accountIds.includes(id) || (selected !== undefined && selected !== id) || (context.accountIds !== undefined && !context.accountIds.includes(id))) deny();
  if (!getDatabase().prepare('SELECT id FROM accounts WHERE id = ? AND is_active = 1').get(id)) deny();
  return id;
}
export async function withAccount<T>(accountId: number, operation: () => Promise<T> | T): Promise<T> {
  const id = requireAccount(accountId);
  const context = requests.getStore()!;
  return requests.run(Object.freeze({ hash: context.hash, accountId: id, accountIds: context.accountIds, audience: context.audience }), async () => {
    const result = await operation();
    requireAccount(id);
    return result;
  });
}

/** Narrow a request to an explicitly authorized set for cross-account exports. */
export async function withAccounts<T>(accountIds: number[], operation: () => Promise<T> | T): Promise<T> {
  if (!Array.isArray(accountIds) || accountIds.length < 1 || accountIds.length > 50 || new Set(accountIds).size !== accountIds.length) deny();
  const ids = accountIds.map(id => requireAccount(id));
  const context = requests.getStore()!;
  return requests.run(Object.freeze({ hash: context.hash, accountIds: Object.freeze(ids), audience: context.audience }), async () => {
    const result = await operation();
    for (const id of ids) requireAccount(id);
    return result;
  });
}
