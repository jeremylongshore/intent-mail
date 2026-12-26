import { safeDiagnostic } from '../security/diagnostics.js';
import { Command } from 'commander';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const packageJsonPath = join(__dirname, '../../package.json');

interface PackageJson {
  version: string;
  description: string;
}

function getPackageInfo(): PackageJson {
  try {
    const content = readFileSync(packageJsonPath, 'utf8');
    return JSON.parse(content) as PackageJson;
  } catch (error) {
    console.error(`Warning: Could not read package.json at ${packageJsonPath}:`, safeDiagnostic(error));
    return { version: '0.0.0', description: 'IntentMail CLI' };
  }
}

const pkg = getPackageInfo();

const program = new Command()
  .name('intentmail')
  .description(pkg.description)
  .version(pkg.version);

const access = program.command('access').description('Administer private account-scoped credentials as the local archive owner');
access.command('issue').requiredOption('--label <label>', 'Credential label')
  .requiredOption('--accounts <ids>', 'Comma-separated explicit account IDs')
  .requiredOption('--file <path>', 'New private credential file outside Git')
  .option('--capabilities <names>', 'Comma-separated capabilities (default: read)')
  .option('--days <days>', 'Expires after 1–365 days (default: 90)')
  .action(async (options) => {
    const { issueCredential } = await import('./commands/access.js');
    await issueCredential(options);
  });
access.command('list').description('List credential metadata without secrets').action(async () => {
  const { listCredentials } = await import('./commands/access.js'); await listCredentials();
});
access.command('revoke <id>').description('Revoke a credential immediately').action(async (id: string) => {
  const { revokeCredential } = await import('./commands/access.js'); await revokeCredential(id);
});

const auth = program.command('auth').description('Authorize read-only archive access from a laptop through SSH');
auth.command('connect <provider>').option('--profile <profile>', 'Explicit consent: archive, write, send, full', 'archive')
  .option('--account <id>', 'Renew this authorized account; provider identity must match')
  .option('--port <port>', 'Loopback callback port forwarded from your laptop', '3000')
  .option('--display-name <name>', 'Account display name')
  .action(async (provider: string, options) => { const { connectAccount } = await import('./commands/auth.js'); await connectAccount(provider, options); });
auth.command('status <accountId>').action(async (accountId: string) => {
  const { showConsent } = await import('./commands/auth.js'); await showConsent(accountId);
});

const policy = program.command('policy').description('Manage per-account archive, export, AI and client permissions as the local owner');
policy.command('show <accountId>').action(async (accountId: string) => {
  const { manageContentPolicy } = await import('./commands/policy.js'); await manageContentPolicy(accountId);
});
policy.command('set <accountId>').requiredOption('--file <path>', 'JSON policy replacing all disclosure permissions for this account')
  .action(async (accountId: string, options: { file: string }) => {
    const { manageContentPolicy } = await import('./commands/policy.js'); await manageContentPolicy(accountId, options.file);
  });

const imap = program.command('imap').description('Preview, verify, register and synchronize a private read-only IMAP archive');
imap.command('presets').description('List secret-free IMAP provider defaults').action(async () => {
  const { IMAP_PRESETS } = await import('../connectors/imap-config.js'); console.log(JSON.stringify(IMAP_PRESETS));
});
imap.command('setup <profile>').description('Show a network-free plan, paths, scope and permission requirements')
  .action(async (profile: string) => {
    const { previewImapSetup } = await import('./commands/imap.js'); console.log(JSON.stringify(previewImapSetup(profile)));
  });
imap.command('verify <profile>').description('Test TLS login and folder access without creating or changing an account')
  .action(async (profile: string) => {
    const { verifyImapSetup } = await import('./commands/imap.js'); console.log(JSON.stringify(await verifyImapSetup(profile)));
  });
const sync = program.command('sync').description('Inspect and retry failed archive messages');
const accounts = program.command('accounts').description('List configured accounts and their available local capabilities');
accounts.command('list').action(async () => {
  const { initDatabase, closeDatabase } = await import('../storage/database.js');
  const { runMigrations } = await import('../storage/migrations.js');
  const { listConfiguredAccounts } = await import('./commands/accounts.js');
  await initDatabase();
  try {
    runMigrations();
    console.log(JSON.stringify(listConfiguredAccounts()));
  } finally { closeDatabase(); }
});
program.command('doctor <accountId>').alias('status')
  .description('Read account coverage, sync freshness, capacity and recovery evidence as JSON; exit 2 when attention is required')
  .action(async (accountId: string) => {
    const { showHealth } = await import('./commands/health.js');
    await showHealth(Number(accountId));
  });
const archive = program.command('archive').description('Inspect and read preserved originals from private local storage');
archive.command('smoke-provider <accountId>').description('Run one consented live read-only sync turn and save a private receipt; updates the local archive')
  .requiredOption('--consent-reference <reference>', 'Owner approval reference (6–128 letters, digits, dots, underscores or hyphens)')
  .requiredOption('--receipt <path>', 'New private receipt outside Git; never overwritten')
  .option('--max-messages <count>', 'Message work budget, 1–100', '10').option('--max-seconds <seconds>', 'Time budget, 1–60', '30')
  .action(async (accountId: string, options: { consentReference: string; receipt: string; maxMessages: string; maxSeconds: string }) => {
    const { smokeProvider } = await import('./commands/provider-smoke.js'); await smokeProvider(Number(accountId), options);
  });
archive.command('snapshot <destination>').description('Create a private consistent local archive bundle for encryption and backup tooling')
  .action(async (destination: string) => {
    const { initDatabase, closeDatabase } = await import('../storage/database.js');
    const { runMigrations } = await import('../storage/migrations.js');
    const { createArchiveSnapshot } = await import('../storage/services/archive-snapshot.js');
    await initDatabase();
    try {
      runMigrations();
      const manifest = await createArchiveSnapshot(destination);
      console.log(JSON.stringify({ destination, state: manifest.state, database: manifest.database,
        blobs: manifest.blobs.length, attachments: manifest.attachments.length, counts: manifest.counts }));
    } finally { closeDatabase(); }
  });
archive.command('restore-pre-upgrade <manifest> <destination>').description('Restore a pre-upgrade database for a matching older application')
  .requiredOption('--schema <version>', 'Exact database schema required by the older application')
  .action(async (manifest: string, destination: string, options: { schema: string }) => {
    const { restorePreUpgradeDatabase } = await import('../storage/services/archive-snapshot.js');
    console.log(JSON.stringify(restorePreUpgradeDatabase(manifest, destination, Number(options.schema))));
  });
archive.command('restore-snapshot <directory> <destination>').description('Restore a verified decrypted bundle into a new offline archive directory')
  .action(async (directory: string, destination: string) => {
    const { restoreArchiveSnapshot } = await import('../storage/services/archive-snapshot.js');
    console.log(JSON.stringify(restoreArchiveSnapshot(directory, destination)));
  });
archive.command('verify-snapshot <directory>').description('Verify a decrypted snapshot against its SQLite records and artifact hashes')
  .action(async (directory: string) => {
    const { verifyArchiveSnapshot } = await import('../storage/services/archive-snapshot.js');
    console.log(JSON.stringify(verifyArchiveSnapshot(directory)));
  });
archive.command('purge-list <accountId>').description('Find interrupted purge jobs after restart; defaults to purging state')
  .option('--state <state>', 'preview, purging, or complete', 'purging').option('--after-id <id>', 'Continue after this plan ID')
  .option('--limit <count>', 'Plans to list, 1–100', '20')
  .action(async (accountId: string, options: { state: 'preview' | 'purging' | 'complete'; afterId?: string; limit: string }) => {
    const { purge } = await import('./commands/purge.js'); await purge(Number(accountId), 'list', options);
  });
archive.command('purge-preview <accountId>').description('Preview explicit local archive erasure and retained copies')
  .option('--emails <ids>', 'Comma-separated local email IDs').option('--sources <ids>', 'Comma-separated unbound source IDs')
  .action(async (accountId: string, options: { emails?: string; sources?: string }) => {
    const { purge } = await import('./commands/purge.js'); await purge(Number(accountId), 'preview', options);
  });
archive.command('purge-commit <accountId> <planId>').description('Begin the exact previewed local purge and perform bounded cleanup')
  .requiredOption('--confirm <fingerprint>', 'Exact fingerprint returned by preview').option('--limit <count>', 'Cleanup files this turn, 1–500', '100')
  .action(async (accountId: string, planId: string, options: { confirm: string; limit: string }) => {
    const { purge } = await import('./commands/purge.js'); await purge(Number(accountId), 'commit', { planId, fingerprint: options.confirm, limit: options.limit });
  });
for (const operation of ['resume', 'status'] as const) archive.command(`purge-${operation} <accountId> <planId>`)
  .description(operation === 'resume' ? 'Resume bounded cleanup of an already confirmed local purge' : 'Inspect a purge journal and retained-copy report')
  .option('--limit <count>', 'Cleanup files this turn, 1–500', '100')
  .action(async (accountId: string, planId: string, options: { limit: string }) => {
    const { purge } = await import('./commands/purge.js'); await purge(Number(accountId), operation, { planId, limit: options.limit });
  });
for (const [command, operation, description] of [
  ['retention', 'state', 'Read local archive retention and collection state'],
  ['disconnect', 'disconnect', 'Stop collection and remove stored OAuth credentials while retaining local mail'],
  ['resume-collection', 'resume', 'Resume disconnected collection after renewing its credentials; retain local mail'],
] as const) archive.command(`${command} <accountId>`).description(description)
  .action(async (accountId: string) => {
    const { retention } = await import('./commands/retention.js'); await retention(Number(accountId), operation);
  });
archive.command('preview <emailId>').description('Read sanitized, untrusted local mail as JSON without fetching remote resources or attachments')
  .action(async (emailId: string) => {
    const { previewMessage } = await import('./commands/preview.js'); await previewMessage(Number(emailId));
  });
archive.command('graph-recovery-log <accountId> <planHash>').description('Read a preserved Graph identity-recovery event')
  .action(async (accountId: string, planHash: string) => {
    const { graphRecoveryLog } = await import('./commands/graph-recovery.js');
    await graphRecoveryLog(Number(accountId), planHash);
  });
archive.command('recover-graph <accountId>').requiredOption('--emails <ids>', 'Comma-separated local email IDs for a verified identity collision')
  .requiredOption('--canonical <id>', 'Local email ID to retain for future provider sync')
  .option('--apply-plan <hash>', 'Apply the exact preview after revalidating its evidence')
  .action(async (accountId: string, options: { emails: string; canonical: string; applyPlan?: string }) => {
    const { graphRecovery } = await import('./commands/graph-recovery.js');
    await graphRecovery(Number(accountId), options.emails.split(',').map(Number), Number(options.canonical), options.applyPlan);
  });
archive.command('group <emailId>').requiredOption('--kind <kind>', 'duplicates or thread')
  .option('--accounts <ids>', 'Explicit comma-separated account IDs; defaults to the message account')
  .action(async (emailId: string, options: { kind: string; accounts?: string }) => {
    const { grouping } = await import('./commands/grouping.js');
    if (options.kind !== 'duplicates' && options.kind !== 'thread') throw new Error('Group kind must be duplicates or thread');
    await grouping({ action: 'read', emailId: Number(emailId), kind: options.kind, accountIds: options.accounts?.split(',').map(Number) });
  });
archive.command('rebuild-embeddings <accountId>').description('Rebuild the selected account’s local embedding index from archived mail')
  .action(async (account: string) => {
    if (!/^[1-9]\d*$/.test(account) || !Number.isSafeInteger(Number(account))) throw new Error('Invalid account ID');
    const { readAccessTokenFile } = await import('../security/credential-file.js');
    const { withAccessToken } = await import('../security/access.js');
    const { initDatabase, closeDatabase } = await import('../storage/database.js');
    const { runMigrations } = await import('../storage/migrations.js');
    const { rebuildLocalEmbeddings } = await import('../ai/local-embedding-search.js');
    const token = readAccessTokenFile();
    await initDatabase();
    try {
      runMigrations();
      console.log(JSON.stringify(await withAccessToken(token, () => rebuildLocalEmbeddings(Number(account)))));
    } finally { closeDatabase(); }
  });
archive.command('rebuild-html-text <accountId>').description('Make the bodies of already archived HTML-only messages searchable')
  .action(async (account: string) => {
    if (!/^[1-9]\d*$/.test(account) || !Number.isSafeInteger(Number(account))) throw new Error('Invalid account ID');
    const { readAccessTokenFile } = await import('../security/credential-file.js');
    const { withAccessToken } = await import('../security/access.js');
    const { initDatabase, closeDatabase } = await import('../storage/database.js');
    const { runMigrations } = await import('../storage/migrations.js');
    const { rebuildHtmlText } = await import('../storage/services/email-storage.js');
    const token = readAccessTokenFile();
    await initDatabase();
    try {
      runMigrations();
      console.log(JSON.stringify(await withAccessToken(token, () => rebuildHtmlText(Number(account)))));
    } finally { closeDatabase(); }
  });
archive.command('rebuild-groups <accountId>').option('--limit <count>', 'Local messages to index this turn, 1–500', '100')
  .option('--refresh-email <id>', 'Requeue one account-owned email after repairing its preserved source')
  .action(async (accountId: string, options: { limit: string; refreshEmail?: string }) => {
    const { grouping } = await import('./commands/grouping.js');
    await grouping({ action: 'rebuild', accountId: Number(accountId), limit: Number(options.limit),
      refreshEmailId: options.refreshEmail === undefined ? undefined : Number(options.refreshEmail) });
  });
archive.command('set-grouping <emailId>').requiredOption('--revision <revision>', 'Current overrideRevision from group output')
  .requiredOption('--duplicates <mode>', 'auto or separate').requiredOption('--threads <mode>', 'auto or separate')
  .action(async (emailId: string, options: { revision: string; duplicates: string; threads: string }) => {
    const { grouping } = await import('./commands/grouping.js');
    if (![options.duplicates, options.threads].every(v => v === 'auto' || v === 'separate')) throw new Error('Grouping mode must be auto or separate');
    await grouping({ action: 'set', emailId: Number(emailId), expectedRevision: Number(options.revision),
      duplicatesEnabled: options.duplicates === 'auto', threadsEnabled: options.threads === 'auto' });
  });
archive.command('sources <accountId>').option('--after-id <id>', 'Continue after this source ID', '0')
  .option('--email-id <id>', 'Filter to one normalized email').option('--limit <count>', 'Page size, 1–500', '100')
  .action(async (accountId: string, options: { afterId: string; emailId?: string; limit: string }) => {
    const { originals } = await import('./commands/originals.js');
    await originals(Number(accountId), { afterId: Number(options.afterId), emailId: options.emailId === undefined ? undefined : Number(options.emailId), limit: Number(options.limit) });
  });
archive.command('read-source <accountId> <sourceId>').option('--offset <bytes>', 'Start at this byte offset', '0')
  .option('--limit <bytes>', 'Maximum chunk bytes, 1–1048576', '262144')
  .action(async (accountId: string, sourceId: string, options: { offset: string; limit: string }) => {
    const { originals } = await import('./commands/originals.js');
    await originals(Number(accountId), { offset: Number(options.offset), limit: Number(options.limit) }, Number(sourceId));
  });
sync.command('collect-oauth <accountId>').description('Collect one bounded Gmail or Microsoft Graph batch')
  .action(async (accountId: string) => {
    const { collectOAuthAccount } = await import('./commands/oauth-sync.js');
    await collectOAuthAccount(Number(accountId));
  });
sync.command('failures <accountId>').option('--after-id <id>', 'Continue after this failure ID', '0')
  .option('--limit <count>', 'Page size, 1–500', '100').option('--include-resolved', 'Include resolved failures')
  .action(async (accountId: string, options: { afterId: string; limit: string; includeResolved?: boolean }) => {
    const { syncFailures } = await import('./commands/sync-failures.js');
    await syncFailures(Number(accountId), { afterId: Number(options.afterId), limit: Number(options.limit), includeResolved: options.includeResolved });
  });
sync.command('retry <accountId> <failureId>').description('Queue one failed item for the next normal sync')
  .action(async (accountId: string, failureId: string) => {
    const { syncFailures } = await import('./commands/sync-failures.js');
    await syncFailures(Number(accountId), {}, Number(failureId));
  });
sync.command('schedule <accountId>').description('Inspect account sync failures and retry deadlines')
  .action(async (accountId: string) => {
    const { syncSchedule } = await import('./commands/sync-schedule.js');
    await syncSchedule(Number(accountId));
  });
sync.command('resume <accountId>').description('Resume after account repair, preserving provider throttles')
  .action(async (accountId: string) => {
    const { syncSchedule } = await import('./commands/sync-schedule.js');
    await syncSchedule(Number(accountId), true);
  });
const keys = program.command('keys').description('Provision and rotate archive encryption keys as the local OS owner');
program.command('runtime-check <accountId>').description('Validate unattended collector credentials without reading provider mail')
  .action(async (accountId: string) => {
    const { initDatabase, closeDatabase } = await import('../storage/database.js');
    const { runMigrations } = await import('../storage/migrations.js');
    const { checkCollectorRuntime } = await import('../security/runtime-check.js');
    await initDatabase();
    try { runMigrations(); console.log(JSON.stringify(await checkCollectorRuntime(Number(accountId)))); }
    finally { closeDatabase(); }
  });
program.command('disk-preflight').description('Check private archive filesystem free space before unattended startup')
  .action(async () => {
    const { statfsSync } = await import('node:fs');
    const { DATA_DIR } = await import('../config.js');
    const required = Number(process.env.INTENTMAIL_MIN_FREE_BYTES ?? 1_073_741_824);
    if (!Number.isSafeInteger(required) || required < 1_048_576) throw new Error('Invalid archive free-space threshold');
    const filesystem = statfsSync(DATA_DIR);
    const availableBytes = filesystem.bavail * filesystem.bsize;
    if (!Number.isSafeInteger(availableBytes) || availableBytes < required) throw new Error('Insufficient archive free space');
    console.log(JSON.stringify({ ready: true, availableBytes, requiredBytes: required }));
  });
program.command('diagnostics').description('Print an owner-only support receipt with no mail, identities, secrets or paths')
  .action(async () => {
    const { initDatabase, closeDatabase } = await import('../storage/database.js');
    const { runMigrations } = await import('../storage/migrations.js');
    const { runtimeDiagnostics } = await import('../security/runtime-check.js');
    await initDatabase();
    try { runMigrations(); console.log(JSON.stringify(runtimeDiagnostics())); }
    finally { closeDatabase(); }
  });
keys.command('create').requiredOption('--file <path>', 'New private key file; existing files are never overwritten')
  .action(async (options: { file: string }) => {
    const { createArchiveKeyFile } = await import('../storage/key-rotation.js');
    createArchiveKeyFile(options.file); console.log(JSON.stringify({ created: true }));
  });
keys.command('rotate').requiredOption('--next-reference <path>', 'Private JSON reference for the replacement key')
  .description('Atomically re-encrypt OAuth tokens; then switch runtime key configuration and restart')
  .action(async (options: { nextReference: string }) => {
    const { rotateArchiveKey } = await import('../storage/key-rotation.js');
    const { initDatabase, closeDatabase } = await import('../storage/database.js');
    const { runMigrations } = await import('../storage/migrations.js');
    await initDatabase();
    try { runMigrations(); console.log(JSON.stringify(rotateArchiveKey(options.nextReference))); }
    finally { closeDatabase(); }
  });
imap.command('register <profile>').description('Register a private JSON profile containing secret references')
  .action(async (profile: string) => {
    const { registerImapAccount } = await import('./commands/imap.js');
    console.log(JSON.stringify(await registerImapAccount(profile)));
  });
imap.command('sync <accountId>').option('--watch', 'Continue collecting with IDLE and periodic polling')
  .action(async (accountId: string, options: { watch?: boolean }) => {
    const { runImapSync } = await import('./commands/imap.js');
    await runImapSync(Number(accountId), !!options.watch);
  });

program
  .command('inbox', { isDefault: true })
  .description('Open the account-scoped mail archive (default command)')
  .option('--account <id>', 'Select an authorized account ID', Number)
  .option('--json', 'Print versioned search metadata as JSON')
  .option('--cursor <cursor>', 'Continue a stable search snapshot')
  .option('--limit <count>', 'Page size (1–100)', Number)
  .action(async (options: { account?: number; json?: boolean; cursor?: string; limit?: number }) => {
    const { runInboxCommand } = await import('./commands/inbox.js');
    await runInboxCommand({ accountId: options.account, json: options.json, cursor: options.cursor, limit: options.limit });
  });

program
  .command('compose')
  .description('Compose a new email')
  .option('--ai', 'Use AI to help draft the email')
  .option('--account <id>', 'Select an authorized account ID', Number)
  .action(async (options: { ai?: boolean; account?: number }) => {
    const { runComposeCommand } = await import('./commands/compose.js');
    await runComposeCommand({ ai: options.ai, accountId: options.account });
  });

program
  .command('search [query]')
  .description('Search the local mail archive')
  .option('--account <id>', 'Select an authorized account ID', Number)
  .option('--json', 'Print versioned search metadata as JSON')
  .option('--cursor <cursor>', 'Continue a stable search snapshot')
  .option('--limit <count>', 'Page size (1–100)', Number)
  .action(async (query: string, options: { account?: number; json?: boolean; cursor?: string; limit?: number }) => {
    const { runSearchCommand } = await import('./commands/search.js');
    await runSearchCommand(query ?? '', { accountId: options.account, json: options.json, cursor: options.cursor, limit: options.limit });
  });

const savedSearch = program.command('saved-search').description('Manage private, account-scoped saved archive queries');
savedSearch.command('save <name> <query>').option('--account <id>', 'Select an authorized account ID', Number)
  .action(async (name: string, query: string, options: { account?: number }) => {
    const { saveSearchCommand } = await import('./commands/saved-search.js');
    await saveSearchCommand(name, query, { accountId: options.account });
  });
savedSearch.command('list').option('--account <id>', 'Select an authorized account ID', Number)
  .action(async (options: { account?: number }) => {
    const { listSavedSearchesCommand } = await import('./commands/saved-search.js');
    await listSavedSearchesCommand({ accountId: options.account });
  });
savedSearch.command('run <name>').option('--account <id>', 'Select an authorized account ID', Number)
  .option('--cursor <cursor>', 'Continue a stable search snapshot').option('--limit <count>', 'Page size (1–100)', Number)
  .action(async (name: string, options: { account?: number; cursor?: string; limit?: number }) => {
    const { runSavedSearchCommand } = await import('./commands/saved-search.js');
    await runSavedSearchCommand(name, { accountId: options.account, cursor: options.cursor, limit: options.limit });
  });
savedSearch.command('delete <name>').option('--account <id>', 'Select an authorized account ID', Number)
  .action(async (name: string, options: { account?: number }) => {
    const { deleteSavedSearchCommand } = await import('./commands/saved-search.js');
    await deleteSavedSearchCommand(name, { accountId: options.account });
  });

program
  .command('config')
  .description('Configure IntentMail (AI provider, email accounts)')
  .action(async () => {
    const { runConfigCommand } = await import('./commands/config.js');
    await runConfigCommand();
  });

program
  .command('serve')
  .description('Run as MCP server (for Claude Desktop integration)')
  .action(async () => {
    const { runServer } = await import('../index.js');
    runServer();
  });

program
  .command('serve-web')
  .description('Run the local web API server (backs the web dashboard)')
  .option('-p, --port <port>', 'Port to listen on (default 4787)')
  .action(async (options: { port?: string }) => {
    const { startApiServer } = await import('../web/server/api-server.js');
    await startApiServer({ port: options.port ? Number(options.port) : undefined });
  });

program.parseAsync().catch((error: unknown) => {
  const diagnostic = safeDiagnostic(error);
  console.error(diagnostic === 'Operation failed'
    ? 'Command failed. Check the selected account, private credential file and required capabilities.'
    : diagnostic);
  process.exitCode = 1;
});
