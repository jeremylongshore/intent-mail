/** Owner-managed disclosure policy. Missing rows mean no external disclosure. */
import { z } from 'zod';
import { getDatabase } from '../storage/database.js';
import { isAccountDisconnected } from '../storage/retention-state.js';
import { hasAccessContext, requireAccess, visibleAccountIds, requireAccount, AccessDeniedError } from './access.js';

export const CLOUD_PROVIDERS = ['openai', 'anthropic', 'vertex', 'groq', 'cerebras'] as const;
export type CloudProvider = typeof CLOUD_PROVIDERS[number];
export type ModelProvider = CloudProvider | 'ollama';
export type ClientAudience = 'local' | 'mcp' | 'http' | 'discord';
export class DisclosureDeniedError extends Error {
  readonly code = 'DISCLOSURE_DENIED';
  constructor() { super('Account disclosure policy denies this destination'); }
}
export function localOrigin(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new DisclosureDeniedError();
  return url.origin;
}
const local = z.object({ endpoint: z.string().transform(localOrigin), model: z.string().min(1).max(200)
  .regex(/^[a-zA-Z0-9_.:/-]+$/).refine(s => !/cloud/i.test(s)), cloudDisabled: z.literal(true) }).strict();
export const ContentPolicySchema = z.object({
  cloudProviders: z.array(z.enum(CLOUD_PROVIDERS)).max(5).default([]),
  externalClients: z.array(z.enum(['mcp', 'http', 'discord'])).max(3).default([]),
  attachmentTextSearch: z.boolean().default(false),
  localModel: local.nullable().default(null),
  localEmbedding: local.extend({ model: z.literal('all-minilm:latest') }).optional(),
  exportsAllowed: z.boolean().default(false),
  archive: z.object({ ownership: z.enum(['personal', 'managed']), allowed: z.boolean(),
    approvalReference: z.string().trim().min(1).max(200) }).strict().nullable().default(null),
}).strict();
export type ContentPolicy = z.infer<typeof ContentPolicySchema>;
const empty: ContentPolicy = { cloudProviders: [], externalClients: [], attachmentTextSearch: false, localModel: null, exportsAllowed: false, archive: null };
export function readContentPolicy(accountId: number): ContentPolicy {
  try {
    const row = getDatabase().prepare('SELECT policy FROM account_content_policy WHERE account_id = ?').get(accountId) as { policy: string } | undefined;
    return ContentPolicySchema.parse(row ? JSON.parse(row.policy) : empty);
  } catch { throw new DisclosureDeniedError(); }
}
export function writeContentPolicy(accountId: number, value: unknown): ContentPolicy {
  if (hasAccessContext()) throw new AccessDeniedError();
  if (!Number.isSafeInteger(accountId) || accountId < 1 || !getDatabase().prepare('SELECT 1 FROM accounts WHERE id = ? AND is_active = 1').get(accountId)) throw new Error('Account is unavailable');
  const policy = ContentPolicySchema.parse(value);
  getDatabase().prepare(`INSERT INTO account_content_policy(account_id, policy) VALUES (?, ?)
    ON CONFLICT(account_id) DO UPDATE SET policy = excluded.policy, updated_at = CURRENT_TIMESTAMP`).run(accountId, JSON.stringify(policy));
  return policy;
}
/** Called by access.ts without recursing into authorization. */
export function requireClientDisclosure(ids: readonly number[], audience: ClientAudience): void {
  if (audience === 'local') return;
  if (!ids.every(id => readContentPolicy(id).externalClients.includes(audience))) throw new DisclosureDeniedError();
}
export function aiPolicies(): ContentPolicy[] {
  requireAccess('read', 'ai');
  const ids = visibleAccountIds();
  if (!ids.length) throw new DisclosureDeniedError();
  for (const id of ids) requireAccount(id);
  return ids.map(readContentPolicy);
}
export function requireModelPolicy(provider: ModelProvider): ContentPolicy[] {
  const policies = aiPolicies();
  if (provider !== 'ollama' && !policies.every(p => p.cloudProviders.includes(provider))) throw new DisclosureDeniedError();
  if (provider === 'ollama' && !policies.every(p => p.localModel !== null)) throw new DisclosureDeniedError();
  return policies;
}
export function currentLocalModel(): NonNullable<ContentPolicy['localModel']> {
  const policies = requireModelPolicy('ollama');
  const first = policies[0].localModel!;
  if (!policies.every(p => p.localModel?.endpoint === first.endpoint && p.localModel.model === first.model)) throw new DisclosureDeniedError();
  return first;
}
export function rethrowDisclosure(error: unknown): void {
  const seen = new Set<unknown>();
  for (let e = error; e instanceof Error && !seen.has(e); e = e.cause) {
    if (e instanceof DisclosureDeniedError || e instanceof AccessDeniedError) throw e;
    seen.add(e);
  }
}

/** Explicit owner approval is required before ingestion, including trusted collectors. */
export function requireIngestionPolicy(accountId: number): void {
  if (hasAccessContext()) { requireAccess('read', 'sync'); requireAccount(accountId); }
  if (isAccountDisconnected(accountId) || !readContentPolicy(accountId).archive?.allowed) throw new DisclosureDeniedError();
}
export function requireExportPolicy(ids: readonly number[]): void {
  if (!ids.length || !ids.every(id => readContentPolicy(id).exportsAllowed)) throw new DisclosureDeniedError();
}
/** Attachment text is derived mail content and stays disabled unless the account owner opts in. */
export function requireAttachmentTextPolicy(accountId: number): void {
  if (hasAccessContext()) requireAccount(accountId);
  if (!readContentPolicy(accountId).attachmentTextSearch) throw new DisclosureDeniedError();
}
