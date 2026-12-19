import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { createAccount, getAccountByEmail } from '../../storage/services/account-storage.js';
import { AccountBackend, EmailProvider } from '../../types/account.js';
import { initDatabase, closeDatabase, getDatabase } from '../../storage/database.js';
import { DB_PATH, BLOBS_DIR, INDEXES_DIR, EXPORTS_DIR } from '../../config.js';
import { runMigrations } from '../../storage/migrations.js';
import { ImapSyncOptionsSchema, saveImapProfile } from '../../storage/services/imap-profile.js';
import { validateImapConfig } from '../../connectors/imap-config.js';
import { connectImapSession, asImapConnectionError } from '../../connectors/imap-session.js';
import { syncImapAccount } from '../../connectors/imap-sync.js';
import { startImapCollector } from '../../sync/imap-collector.js';
import { assertPrivateStatePath } from '../../storage/private-state.js';
import { withAccessToken, withAccount, requireAccess } from '../../security/access.js';
import { readAccessTokenFile } from '../../security/credential-file.js';

const SetupProfileSchema = z.object({ connection: z.unknown(), sync: z.unknown().optional() }).strict();
const MAX_ESTIMATED_FOLDERS = 256;
function readSetupProfile(path: string) {
  try {
    const raw: unknown = JSON.parse(readFileSync(assertPrivateStatePath(path), 'utf8'));
    const parsed = SetupProfileSchema.safeParse(raw);
    if (!parsed.success) throw new Error();
    const connection = validateImapConfig(parsed.data.connection);
    const sync = ImapSyncOptionsSchema.parse(parsed.data.sync ?? {});
    return { connection, sync };
  } catch {
    throw Object.assign(new Error('Invalid private IMAP profile; check file permissions and profile fields'), { code: 'IMAP_PROFILE_INVALID' });
  }
}

/** Local-only preview. Does not initialize the database, resolve secrets or contact a server. */
export function previewImapSetup(path: string) {
  const { connection, sync } = readSetupProfile(path);
  return {
    network: 'not contacted', accountWillBeCreated: false,
    provider: 'imap', preset: connection.preset, server: { host: connection.host, port: connection.port, tls: connection.tls },
    identity: { primary: connection.user, explicitlyProvidedAliases: sync.aliases },
    archiveScope: { backfillDays: sync.backfillDays, folderSelection: sync.folderSelection ?? 'all selectable folders except exclusions',
      estimate: 'available after verify; counts are all-time upper bounds, not an exact count inside the backfill window' },
    capabilities: { mailboxAccess: ['read'], collection: ['read', 'sync'], providerWrites: [], export: 'requires a separate owner policy decision' },
    statePaths: { database: DB_PATH, blobs: BLOBS_DIR, indexes: INDEXES_DIR, exports: EXPORTS_DIR },
    policy: { tlsVerification: 'required', archiveConsent: 'must be approved separately', managedAccountExport: 'not assumed; confirm permission with the account owner' },
    aliases: 'IMAP does not publish verified mailbox aliases; only explicit profile aliases are shown and they do not create accounts',
  };
}

/** Authenticate read-only, discover selectable folders and collect bounded count estimates before persistence. */
export async function verifyImapSetup(path: string) {
  const { connection, sync } = readSetupProfile(path);
  const client = await connectImapSession(connection);
  try {
    const listed = await client.list();
    const selectable = listed.filter(folder => !folder.flags.has('\\Noselect'));
    const include = sync.folderSelection?.include;
    const exclude = new Set(sync.folderSelection?.exclude ?? []);
    const missing = (include ?? []).filter(folder => !selectable.some(item => item.path === folder));
    if (missing.length) throw Object.assign(new Error('One or more explicitly selected IMAP folders are unavailable'), { code: 'IMAP_FOLDER_SELECTION_INVALID' });
    const selected = selectable.filter(folder => include ? include.includes(folder.path) : true).filter(folder => !exclude.has(folder.path));
    if (selected.length > MAX_ESTIMATED_FOLDERS) throw Object.assign(new Error('Too many folders for bounded setup estimation'), { code: 'IMAP_SETUP_FOLDER_LIMIT' });
    const estimates: Array<{ folder: string; allTimeMessageCountUpperBound: number | null }> = [];
    for (const folder of selected) {
      try {
        const status = await client.status(folder.path, { messages: true });
        estimates.push({ folder: folder.path, allTimeMessageCountUpperBound: status && Number.isSafeInteger(status.messages) ? status.messages! : null });
      } catch { estimates.push({ folder: folder.path, allTimeMessageCountUpperBound: null }); }
    }
    return { verified: true, login: 'successful', tls: 'verified', selectableFolders: selectable.map(folder => folder.path),
      selectedFolders: selected.map(folder => folder.path), excludedFolders: selectable.filter(folder => !selected.includes(folder)).map(folder => folder.path),
      backfillDays: sync.backfillDays, estimate: { method: 'read-only STATUS counts', exactForBackfillWindow: false,
        allTimeMessageCountUpperBound: estimates.every(item => item.allTimeMessageCountUpperBound !== null)
          ? estimates.reduce((sum, item) => sum + item.allTimeMessageCountUpperBound!, 0) : null, folders: estimates },
      aliases: { values: sync.aliases, source: sync.aliases.length ? 'explicit profile input' : 'not provided by generic IMAP' } };
  } catch (error) {
    if (error instanceof Error && 'code' in error && typeof error.code === 'string' && error.code.startsWith('IMAP_')) throw error;
    throw asImapConnectionError(error);
  } finally {
    try { await client.logout(); } catch { client.close(); }
  }
}

export async function registerImapAccount(path: string): Promise<{ accountId: number; verification: Awaited<ReturnType<typeof verifyImapSetup>> }> {
  const { connection, sync } = readSetupProfile(path);
  const verification = await verifyImapSetup(path); // A failed test login or TLS check cannot leave a half-registered account.
  await initDatabase(); runMigrations();
  try {
    const accountId = getDatabase().transaction(() => {
      const account = getAccountByEmail(connection.user, false, AccountBackend.IMAP) ?? createAccount({ provider: EmailProvider.IMAP, email: connection.user });
      saveImapProfile(account.id, connection, sync);
      return account.id;
    })();
    return { accountId, verification };
  }
  finally { closeDatabase(); }
}

export async function runImapSync(accountId: number, watch = false): Promise<void> {
  if (!Number.isSafeInteger(accountId) || accountId < 1) throw new Error('A positive account ID is required');
  const token = readAccessTokenFile();
  await initDatabase(); runMigrations();
  try {
    await withAccessToken(token, () => withAccount(accountId, async () => {
      requireAccess('read', 'sync');
      if (!watch) {
        const result = await syncImapAccount(accountId);
        requireAccess('read', 'sync');
        console.log(JSON.stringify(result));
        if (result.coverage.some(folder => folder.status === 'failed')) process.exitCode = 1;
        return;
      }
      const collector = startImapCollector(accountId, result => { requireAccess('read', 'sync'); console.log(JSON.stringify(result)); }, code => console.error(code));
      const stop = () => { void collector.stop(); };
      process.once('SIGINT', stop); process.once('SIGTERM', stop);
      try { await collector.done; }
      finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
    }));
  } finally { closeDatabase(); }
}
