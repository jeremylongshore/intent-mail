/** Private child-process fixture. Provider HTTP transports are replaced before any request. */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { initDatabase, closeDatabase, getDatabase } from '../../src/storage/database.js';
import { withAccessToken, withAccount } from '../../src/security/access.js';
import { readAccessTokenFile } from '../../src/security/credential-file.js';
import { getSyncSchedule } from '../../src/sync/schedule.js';
import { scriptedTransport } from './transports.js';
import { sha, type Provider, type Phase } from './corpus.js';
export interface WorkerConfig { provider: Provider; accountId: number; count: number; phase: Phase; fault: string; log: string; receipt: string }
const config = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as WorkerConfig;
await initDatabase(); const db = getDatabase();
const state = () => ({ rows: (db.prepare('SELECT COUNT(*) n FROM emails WHERE account_id=?').get(config.accountId) as { n: number }).n,
  cursor: sha(JSON.stringify(db.prepare('SELECT folder_id,revision,cursor_json FROM sync_cursors WHERE account_id=? ORDER BY folder_id').all(config.accountId))) });
function crash(rows?: number, cursorFolder?: string, cursorRevision?: number) {
  // SQL supplies trigger state: better-sqlite3 deliberately forbids reentrant prepares in UDF callbacks.
  writeFileSync(config.receipt, JSON.stringify({ boundary: config.fault, inTransaction: db.inTransaction,
    ...(rows === undefined ? state() : { rows, cursorFolder, cursorRevision }) }), { mode: 0o600 });
  process.kill(process.pid, 'SIGKILL'); return 0;
}
if (config.fault === 'transaction') {
  db.function('fixture_kill', (rows: number, folder: string, revision: number) => crash(rows, folder, revision));
  db.exec(`CREATE TEMP TRIGGER fixture_kill_in_page BEFORE INSERT ON emails
    WHEN (SELECT COUNT(*) FROM emails WHERE account_id=NEW.account_id)>=3 BEGIN SELECT fixture_kill((SELECT COUNT(*) FROM emails WHERE account_id=NEW.account_id),'',0); END`);
} else if (config.fault === 'cursor') {
  db.function('fixture_kill', (rows: number, folder: string, revision: number) => crash(rows, folder, revision));
  for (const event of ['INSERT', 'UPDATE']) db.exec(`CREATE TEMP TRIGGER fixture_kill_cursor_${event} AFTER ${event} ON sync_cursors
    WHEN (SELECT COUNT(*) FROM emails WHERE account_id=NEW.account_id)>=3 BEGIN SELECT fixture_kill((SELECT COUNT(*) FROM emails WHERE account_id=NEW.account_id),NEW.folder_id,NEW.revision); END`);
}
const transport = scriptedTransport(config.count, config.phase, config.fault, config.log);
globalThis.fetch = config.provider === 'graph' ? transport.graph : async () => { throw new Error('Unexpected fixture network request'); };
let run: () => Promise<{ caughtUp: boolean }>;
// Keep each provider turn below the production 120s lease even on a loaded runner.
// The corpus size and per-page crash boundaries remain unchanged across bounded turns.
const options = { maxMessages: 250, maxPages: 100, maxElapsedMs: 120000 };
if (config.provider === 'gmail') {
  const { GmailOAuth } = await import('../../src/connectors/gmail/oauth.js');
  const { GmailClient } = await import('../../src/connectors/gmail/client.js');
  const { GmailSync } = await import('../../src/connectors/gmail/sync.js');
  const oauth = new GmailOAuth({ clientId: 'synthetic', clientSecret: 'synthetic', redirectUri: 'http://localhost/cb', scopes: ['https://www.googleapis.com/auth/gmail.readonly'] });
  oauth.setCredentials({ accessToken: 'synthetic', refreshToken: 'synthetic', expiresAt: '2099-01-01T00:00:00Z' });
  oauth.getClient().transporter.request = transport.gmail as never;
  const sync = new GmailSync(new GmailClient(oauth, { maxRetries: 1 }), config.accountId); run = () => sync.run(options);
} else if (config.provider === 'graph') {
  const { OutlookOAuth } = await import('../../src/connectors/outlook/oauth.js');
  const { OutlookClient } = await import('../../src/connectors/outlook/client.js');
  const { OutlookSync } = await import('../../src/connectors/outlook/sync.js');
  const oauth = new OutlookOAuth({ clientId: 'synthetic', clientSecret: 'synthetic', redirectUri: 'http://localhost/cb', tenantId: 'common' });
  oauth.setCredentials({ accessToken: 'synthetic', refreshToken: 'synthetic', expiresAt: '2099-01-01T00:00:00Z' });
  const sync = new OutlookSync(new OutlookClient(oauth, { retryPolicy: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, retryableStatuses: new Set([503]) } }), config.accountId);
  run = () => sync.run(options);
} else {
  const { syncImapAccount } = await import('../../src/connectors/imap-sync.js'); run = () => syncImapAccount(config.accountId, options);
}
try {
  await withAccessToken(readAccessTokenFile(), () => withAccount(config.accountId, async () => {
    for (let turn = 0; turn < Math.ceil(config.count / 100) + 50; turn++) {
      const schedule = getSyncSchedule(config.accountId);
      if (schedule.nextAttemptAt && schedule.nextAttemptAt > Date.now()) {
        const wait = schedule.nextAttemptAt - Date.now(); assert.ok(wait < 5000, 'Unexpected fixture backoff'); await delay(wait + 5);
      }
      const result = await run();
      if (config.fault === 'after-commit' && state().rows > 0) crash();
      if (result.caughtUp) { writeFileSync(config.receipt, JSON.stringify({ ...state(), caughtUp: true, turns: turn + 1 }), { mode: 0o600 }); return; }
    }
    throw new Error('Qualification exceeded bounded sync turns');
  }));
} finally { closeDatabase(); }
