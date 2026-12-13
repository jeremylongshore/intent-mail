import { SecretReferenceSchema, resolveSecret, type SecretReference } from '../security/secret-source.js';
import { z } from 'zod';

export const ImapSecretSchema = SecretReferenceSchema;
export type ImapSecret = SecretReference;
export const ImapConfigSchema = z.object({
  host: z.string().min(1).max(253).regex(/^[a-zA-Z0-9.:-]+$/),
  port: z.number().int().min(1).max(65535),
  tls: z.enum(['implicit', 'starttls']),
  user: z.string().min(1).max(320).regex(/^[^\r\n\0]+$/),
  password: ImapSecretSchema,
  preset: z.enum(['generic', 'gmail']).default('generic'),
  readOnly: z.boolean().default(true),
  ca: z.string().optional(),
}).strict();
export type ImapConfig = z.infer<typeof ImapConfigSchema>;

/** Public, secret-free provider defaults; callers may override only via a validated profile. */
export const IMAP_PRESETS = Object.freeze([
  Object.freeze({ id: 'generic', host: null, port: 993, tls: 'implicit' as const, readOnly: true }),
  Object.freeze({ id: 'gmail', host: 'imap.gmail.com', port: 993, tls: 'implicit' as const, readOnly: true }),
]);

export class ImapConfigurationError extends Error {
  readonly code = 'IMAP_CONFIGURATION_INVALID';
  constructor() { super('Invalid IMAP configuration; check host, port, TLS mode, user and secret reference'); }
}

/** Do not include Zod issues or input values: callers may accidentally pass a secret. */
export function validateImapConfig(input: unknown): ImapConfig {
  const parsed = ImapConfigSchema.safeParse(input);
  if (!parsed.success) throw new ImapConfigurationError();
  if (parsed.data.preset === 'gmail' && parsed.data.host !== 'imap.gmail.com') throw new ImapConfigurationError();
  return parsed.data;
}

export function hasImapConfiguration(env: NodeJS.ProcessEnv = process.env): boolean {
  return Object.keys(env).some(k => k.startsWith('IMAP_') && env[k] !== undefined) || !!env.GMAIL_APP_PASSWORD;
}

/** Explicit IMAP settings always win over the optional legacy Gmail preset. */
export function imapConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ImapConfig {
  const generic = Object.keys(env).some(k => k.startsWith('IMAP_') && env[k] !== undefined);
  if (!generic && env.GMAIL_APP_PASSWORD) {
    return validateImapConfig({ host: 'imap.gmail.com', port: 993, tls: 'implicit',
      user: env.GMAIL_USER_EMAIL, password: { kind: 'env', name: 'GMAIL_APP_PASSWORD' }, preset: 'gmail' });
  }
  if (env.IMAP_READ_ONLY !== undefined && !['true', 'false'].includes(env.IMAP_READ_ONLY)) throw new ImapConfigurationError();
  const sops = env.IMAP_PASSWORD_SOPS_FILE !== undefined || env.IMAP_PASSWORD_SOPS_KEY !== undefined;
  if (sops && (env.IMAP_PASSWORD !== undefined || env.IMAP_PASSWORD_ENV !== undefined)) throw new ImapConfigurationError();
  if (env.IMAP_PASSWORD_ENV !== undefined && env.IMAP_PASSWORD !== undefined) throw new ImapConfigurationError();
  const tls = env.IMAP_TLS ?? 'implicit';
  return validateImapConfig({
    host: env.IMAP_HOST, port: Number(env.IMAP_PORT ?? (tls === 'implicit' ? 993 : 143)),
    tls, user: env.IMAP_USER,
    password: sops ? { kind: 'sops', path: env.IMAP_PASSWORD_SOPS_FILE, key: env.IMAP_PASSWORD_SOPS_KEY }
      : { kind: 'env', name: env.IMAP_PASSWORD_ENV ?? 'IMAP_PASSWORD' },
    preset: 'generic', readOnly: env.IMAP_READ_ONLY !== 'false',
  });
}

/** Resolve again for each connection; revocation must not be hidden by a cache. */
export async function resolveImapSecret(reference: ImapSecret, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const parsed = ImapSecretSchema.safeParse(reference);
  if (!parsed.success) throw new ImapConfigurationError();
  return resolveSecret(parsed.data, env);
}
