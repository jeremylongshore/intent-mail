import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { z } from 'zod';

const envName = z.string().regex(/^[A-Za-z_][A-Za-z_0-9]*$/);
export const ImapSecretSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('env'), name: envName }).strict(),
  z.object({ kind: z.literal('sops'), path: z.string().refine(isAbsolute), key: envName }).strict(),
]);
export type ImapSecret = z.infer<typeof ImapSecretSchema>;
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

/** No shell, no plaintext file, bounded output/time, no child-process error propagation. */
export async function resolveImapSecret(reference: ImapSecret, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const parsed = ImapSecretSchema.safeParse(reference);
  if (!parsed.success) throw new ImapConfigurationError();
  let secret: string | undefined;
  if (reference.kind === 'env') secret = env[reference.name];
  else {
    secret = await new Promise<string>((resolve, reject) => {
      const format = reference.path.endsWith('.env') ? 'dotenv' : reference.path.endsWith('.json') ? 'json' : 'yaml';
      execFile('sops', ['--decrypt', '--input-type', format, '--extract', JSON.stringify([reference.key]), reference.path],
        { encoding: 'utf8', timeout: 15_000, maxBuffer: 64 * 1024, env }, (error, stdout) => {
          if (error) reject(new Error('IMAP secret could not be decrypted'));
          else resolve(stdout.replace(/\r?\n$/, ''));
        });
    });
  }
  if (!secret || secret.length > 16384 || /[\r\n\0]/.test(secret)) throw new Error('IMAP secret is missing or invalid');
  return secret;
}
