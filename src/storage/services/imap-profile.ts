import { z } from 'zod';
import { AccountBackend } from '../../types/account.js';
import { validateImapConfig, type ImapConfig } from '../../connectors/imap-config.js';
import { getAccountById } from './account-storage.js';
import { getDatabase } from '../database.js';

export const ImapSyncOptionsSchema = z.object({
  backfillDays: z.number().int().min(1).max(36500).default(30),
  sentFolder: z.string().min(1).max(2048).optional(),
  folderSelection: z.object({
    include: z.array(z.string().min(1).max(2048)).max(10000).optional(),
    exclude: z.array(z.string().min(1).max(2048)).max(10000).default([]),
  }).strict().optional(),
  aliases: z.array(z.string().email().max(320)).max(50).default([]),
  pageSize: z.number().int().min(1).max(100).default(50),
  uidWindow: z.number().int().min(1).max(10000).default(1000),
  maxPages: z.number().int().min(1).max(1000).default(20),
  maxMessageBytes: z.number().int().min(1024).max(64 * 1024 * 1024).default(16 * 1024 * 1024),
  pollingInterval: z.number().int().min(1000).max(24 * 60 * 60 * 1000).default(60_000),
}).strict();
export type ImapSyncOptions = z.infer<typeof ImapSyncOptionsSchema>;
export interface ImapProfile { accountId: number; connection: ImapConfig; options: ImapSyncOptions }

function checked(accountId: number, connection: unknown, options: unknown): ImapProfile {
  const config = validateImapConfig(connection);
  const parsed = ImapSyncOptionsSchema.safeParse(options);
  const account = getAccountById(accountId);
  if (!parsed.success || !account || account.backend !== AccountBackend.IMAP || !config.readOnly ||
      config.user.toLowerCase() !== account.email.toLowerCase()) {
    throw new Error('Invalid IMAP profile: account identity, read-only connection and bounded options required');
  }
  return { accountId, connection: config, options: parsed.data };
}

export function saveImapProfile(accountId: number, connection: unknown, options: unknown = {}): ImapProfile {
  const profile = checked(accountId, connection, options);
  const old = getImapProfile(accountId);
  if (old && getDatabase().prepare('SELECT 1 FROM sync_cursors WHERE account_id=? LIMIT 1').get(accountId)) {
    const identity = (p: ImapProfile) => JSON.stringify([p.connection.host, p.connection.port, p.connection.tls,
      p.connection.user.toLowerCase(), p.options.backfillDays, p.options.sentFolder]);
    if (identity(old) !== identity(profile)) throw new Error('IMAP source/window is locked after synchronization; use a separately registered account');
  }
  getDatabase().prepare(`INSERT INTO imap_profiles(account_id,connection_json,options_json) VALUES (?,?,?)
    ON CONFLICT(account_id) DO UPDATE SET connection_json=excluded.connection_json,
    options_json=excluded.options_json, updated_at=datetime('now')`)
    .run(accountId, JSON.stringify(profile.connection), JSON.stringify(profile.options));
  return profile;
}

export function getImapProfile(accountId: number): ImapProfile | null {
  const row = getDatabase().prepare('SELECT connection_json,options_json FROM imap_profiles WHERE account_id=?')
    .get(accountId) as { connection_json: string; options_json: string } | undefined;
  return row ? checked(accountId, JSON.parse(row.connection_json), JSON.parse(row.options_json)) : null;
}

export function listImapProfileIds(): number[] {
  return (getDatabase().prepare(`SELECT p.account_id FROM imap_profiles p JOIN accounts a ON a.id=p.account_id
    WHERE a.is_active=1 AND a.backend='imap' ORDER BY p.account_id`).all() as Array<{ account_id: number }>).map(r => r.account_id);
}
