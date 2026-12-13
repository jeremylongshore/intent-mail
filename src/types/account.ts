/**
 * Account Type Definitions
 *
 * Zod schemas and TypeScript types for email account entities.
 */

import { z } from 'zod';

/**
 * Supported email providers
 */
export enum EmailProvider {
  GMAIL = 'gmail',
  OUTLOOK = 'outlook',
  IMAP = 'imap',
}

export enum AccountBackend {
  GMAIL_API = 'gmail-api',
  MICROSOFT_GRAPH = 'microsoft-graph',
  IMAP = 'imap',
}

export const OAuthProviderSchema = z.enum([EmailProvider.GMAIL, EmailProvider.OUTLOOK]);
export const CapabilitySchema = z.enum([
  'read', 'attachments', 'raw', 'flags', 'folders', 'draft', 'send', 'delete', 'watch', 'oauth-api',
]);
export type ProviderCapability = z.infer<typeof CapabilitySchema>;

export function defaultBackend(provider: EmailProvider): AccountBackend {
  switch (provider) {
    case EmailProvider.GMAIL: return AccountBackend.GMAIL_API;
    case EmailProvider.OUTLOOK: return AccountBackend.MICROSOFT_GRAPH;
    case EmailProvider.IMAP: return AccountBackend.IMAP;
  }
}

/** Implemented adapter operations, NOT consent or authorization to invoke them. */
export function backendCapabilities(backend: AccountBackend): ProviderCapability[] {
  switch (backend) {
    case AccountBackend.GMAIL_API: return ['read', 'attachments', 'raw', 'flags', 'folders', 'draft', 'send', 'delete', 'watch', 'oauth-api'];
    case AccountBackend.MICROSOFT_GRAPH: return ['read', 'attachments', 'flags', 'folders', 'draft', 'send', 'delete', 'oauth-api'];
    // Generic IMAP account storage precedes adapter qualification (e23.6/e23.7).
    case AccountBackend.IMAP: return [];
  }
}

export class CapabilityUnavailableError extends Error {
  readonly code = 'CAPABILITY_UNAVAILABLE';
  constructor(public backend: AccountBackend, public capability: ProviderCapability) {
    super(`Backend ${backend} does not implement capability ${capability}`);
    this.name = 'CapabilityUnavailableError';
  }
}

export function requireBackendCapability(backend: AccountBackend, capability: ProviderCapability): void {
  if (!backendCapabilities(backend).includes(capability)) throw new CapabilityUnavailableError(backend, capability);
}

/**
 * OAuth tokens schema
 */
export const OAuthTokensSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresAt: z.string(),  // ISO 8601
  grantedScopes: z.array(z.string()).optional(),
});

export type OAuthTokens = z.infer<typeof OAuthTokensSchema>;

/**
 * Account sync state schema
 */
export const SyncStateSchema = z.object({
  lastHistoryId: z.string().optional(),  // Gmail History API
  deltaToken: z.string().optional(),      // Outlook Graph API
  lastSyncAt: z.string().optional(),      // ISO 8601
});

export type SyncState = z.infer<typeof SyncStateSchema>;

/**
 * Watch state schema (for push notifications)
 */
export const WatchStateSchema = z.object({
  expiration: z.string().optional(),      // ISO 8601 - when watch expires
  historyId: z.string().optional(),       // History ID when watch was set up
  pushEnabled: z.boolean().default(false),
});

export type WatchState = z.infer<typeof WatchStateSchema>;

/**
 * Account schema (domain object)
 */
export const AccountSchema = z.object({
  id: z.number().int().positive(),
  provider: z.nativeEnum(EmailProvider),
  backend: z.nativeEnum(AccountBackend),
  capabilities: z.array(CapabilitySchema),
  email: z.string().email(),
  displayName: z.string().optional(),

  // OAuth tokens (optional - may not be loaded for privacy)
  tokens: OAuthTokensSchema.optional(),

  // Sync state
  syncState: SyncStateSchema.optional(),

  // Watch state (push notifications)
  watchState: WatchStateSchema.optional(),

  // Status
  isActive: z.boolean(),

  // Timestamps
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type Account = z.infer<typeof AccountSchema>;

/**
 * Account row (database representation with snake_case)
 */
export interface AccountRow {
  id: number;
  provider: string;
  backend: AccountBackend;
  email: string;
  display_name: string | null;

  // OAuth tokens
  access_token: string | null;
  refresh_token: string | null;
  token_expires_at: string | null;
  token_enc_version?: number; // 0 = plaintext (legacy), 1 = AES-256-GCM

  // Delta sync state
  last_history_id: string | null;
  delta_token: string | null;
  last_sync_at: string | null;

  // Push notification / watch state
  watch_expiration: string | null;
  watch_history_id: string | null;
  push_enabled: number;  // 0 or 1

  // Status
  is_active: number;  // 0 or 1

  // Timestamps
  created_at: string;
  updated_at: string;
}

/**
 * Create account input
 */
export const CreateAccountInputSchema = z.object({
  provider: z.nativeEnum(EmailProvider),
  backend: z.nativeEnum(AccountBackend).optional(),
  email: z.string().email(),
  displayName: z.string().optional(),
  tokens: OAuthTokensSchema.optional(),
}).superRefine((input, context) => {
  const backend = input.backend ?? defaultBackend(input.provider);
  if (backend !== AccountBackend.IMAP && backend !== defaultBackend(input.provider)) {
    context.addIssue({ code: 'custom', message: 'Provider and backend do not match', path: ['backend'] });
  }
  if (backend !== AccountBackend.IMAP && !input.tokens) {
    context.addIssue({ code: 'custom', message: 'OAuth API accounts require tokens', path: ['tokens'] });
  }
  if (backend === AccountBackend.IMAP && input.tokens) {
    context.addIssue({ code: 'custom', message: 'IMAP credentials must use a secret reference, not OAuth token fields', path: ['tokens'] });
  }
});

export type CreateAccountInput = z.infer<typeof CreateAccountInputSchema>;

/**
 * Update tokens input
 */
export const UpdateTokensInputSchema = z.object({
  accountId: z.number().int().positive(),
  tokens: OAuthTokensSchema,
});

export type UpdateTokensInput = z.infer<typeof UpdateTokensInputSchema>;

/**
 * Update sync state input
 */
export const UpdateSyncStateInputSchema = z.object({
  accountId: z.number().int().positive(),
  syncState: SyncStateSchema,
});

export type UpdateSyncStateInput = z.infer<typeof UpdateSyncStateInputSchema>;

/**
 * Account with email count (for list views)
 */
export const AccountWithStatsSchema = AccountSchema.extend({
  emailCount: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative(),
});

export type AccountWithStats = z.infer<typeof AccountWithStatsSchema>;
