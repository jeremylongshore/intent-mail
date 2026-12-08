/** Discord disclosure is disabled until an owner binds a user to a private grant. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { readAccessTokenFile } from '../security/credential-file.js';
import { z } from 'zod';
import type { ChatInputCommandInteraction } from 'discord.js';
import { MessageFlags } from 'discord.js';
import { assertPrivateStatePath } from '../storage/private-state.js';
import { openArchiveConnector } from '../agents/archive-connector.js';
import type { EmailConnector } from '../agents/email-connector.js';
import { withConnectorAccess } from '../security/connector-session.js';
import { AccessDeniedError, requireAccess, requireAccount, type Capability } from '../security/access.js';

const BindingSchema = z.object({ accountId: z.number().int().positive(), credentialFile: z.string().min(1), notifications: z.boolean().default(false) }).strict();
const BindingsSchema = z.object({ users: z.record(z.string().regex(/^\d{17,20}$/), BindingSchema) }).strict();
export type DiscordBinding = z.infer<typeof BindingSchema>;
export function readDiscordBindings(): Record<string, DiscordBinding> {
  const path = process.env.INTENTMAIL_DISCORD_BINDINGS_FILE;
  if (!path) throw new AccessDeniedError();
  let fd: number | undefined;
  try {
    fd = openSync(assertPrivateStatePath(path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o600 || stat.size > 65_536) throw new AccessDeniedError();
    const bytes = Buffer.alloc(65_537);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > 65_536) throw new AccessDeniedError();
    const parsed = BindingsSchema.parse(JSON.parse(bytes.subarray(0, length).toString('utf8')));
    if (Object.keys(parsed.users).length > 100) throw new AccessDeniedError();
    return parsed.users;
  } catch { throw new AccessDeniedError(); }
  finally { if (fd !== undefined) closeSync(fd); }
}
function bindingFor(userId: string): DiscordBinding {
  const users = readDiscordBindings();
  if (!Object.hasOwn(users, userId)) throw new AccessDeniedError();
  return users[userId];
}
interface Identity { userId: string; binding: DiscordBinding; grantId: string; credentialHash: string; connector: EmailConnector }
function credentialHash(binding: DiscordBinding): string {
  return createHash('sha256').update(readAccessTokenFile(binding.credentialFile)).digest('hex');
}
const identities = new AsyncLocalStorage<Identity>();
/** Direct draft helpers and outbound response boundaries require the same principal. */
export function requireDiscordAccess(userId: string, ...capabilities: Capability[]): string {
  const identity = identities.getStore();
  const grant = requireAccess('read', ...capabilities);
  if (!identity || identity.userId !== userId || identity.grantId !== grant.id) throw new AccessDeniedError();
  const current = bindingFor(userId);
  if (current.accountId !== identity.binding.accountId || current.credentialFile !== identity.binding.credentialFile || credentialHash(current) !== identity.credentialHash) throw new AccessDeniedError();
  requireAccount(current.accountId);
  return `${userId}:${grant.id}:${current.accountId}`;
}
export async function withDiscordUser<T>(userId: string, capabilities: readonly Capability[], operation: (connector: EmailConnector, binding: DiscordBinding) => Promise<T>): Promise<T> {
  const binding = bindingFor(userId);
  const connector = await openArchiveConnector({ ...binding, audience: 'discord' });
  return withConnectorAccess(connector, ['read', ...capabilities], () => identities.run({ userId, binding, grantId: requireAccess().id, credentialHash: credentialHash(binding), connector }, async () => {
    requireDiscordAccess(userId, ...capabilities);
    const result = await operation(connector, binding);
    requireDiscordAccess(userId, ...capabilities);
    return result;
  }));
}
/** Wrap every direct handler as well as the central dispatcher. */
export async function withDiscordInteraction(interaction: ChatInputCommandInteraction, capabilities: readonly Capability[], operation: (interaction: ChatInputCommandInteraction, connector: EmailConnector) => Promise<void>): Promise<void> {
  const userId = interaction.user.id;
  await withDiscordUser(userId, capabilities, async connector => {
    const guarded = new Proxy(interaction, {
      get(target, property) {
        const member = Reflect.get(target, property, target);
        if (['reply', 'deferReply', 'editReply', 'followUp'].includes(String(property))) {
          return async (options: unknown = {}) => withConnectorAccess(connector, ['read', ...capabilities], () => {
            requireDiscordAccess(userId, ...capabilities);
            const payload = typeof options === 'string' ? { content: options } : options as Record<string, unknown>;
            return member.call(target, { ...payload,
              ...(property === 'reply' || property === 'deferReply' || property === 'followUp' ? { flags: MessageFlags.Ephemeral, ephemeral: true } : {}),
              ...(property === 'deferReply' ? {} : { allowedMentions: { parse: [] } }),
            });
          });
        }
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
    await operation(guarded, connector);
  });
}

/** Helpers cannot substitute a connector from another account or a demonstration transport. */
export function discordConnector(userId: string, ...capabilities: Capability[]): EmailConnector {
  requireDiscordAccess(userId, ...capabilities);
  return identities.getStore()!.connector;
}
export function requireDiscordNotifications(userId: string): string {
  const key = requireDiscordAccess(userId);
  if (!bindingFor(userId).notifications) throw new AccessDeniedError();
  return key;
}
