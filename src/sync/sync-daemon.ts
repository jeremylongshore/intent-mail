import { safeDiagnostic } from '../security/diagnostics.js';
/**
 * Sync Daemon
 *
 * Background service for:
 * 1. Processing push notifications from Gmail Pub/Sub
 * 2. Automatic watch renewal before expiration
 * 3. Periodic polling fallback for accounts without push
 */

import { getDatabase } from '../storage/database.js';
import { isAccountDisconnected } from '../storage/retention-state.js';
import { createLogger } from '../utils/logger.js';
import { AccountRow, EmailProvider } from '../types/account.js';
import { createGmailSync } from '../connectors/gmail/index.js';
import { getProviderClientForAccount } from '../connectors/provider-client.js';
import { createOutlookSync } from '../connectors/outlook/sync.js';
import { mapWithConcurrency, prioritizeAccounts } from './sync-orchestrator.js';
import { listImapProfileIds } from '../storage/services/imap-profile.js';
import { startImapCollector, type ImapCollector } from './imap-collector.js';
import {
  startWatch,
  getAccountsWithExpiringWatches,
  getAccountsWithPushEnabled,
  logPushNotification,
  markPushNotificationProcessed,
} from './watch-manager.js';

const log = createLogger({ module: 'sync-daemon' });

/**
 * Daemon configuration
 */
export interface DaemonConfig {
  /** Pub/Sub topic for Gmail push notifications */
  pubsubTopic: string;
  /** Interval for checking watch renewals (ms) */
  renewalCheckInterval: number;
  /** Interval for polling accounts without push (ms) */
  pollingInterval: number;
  /** Whether to enable automatic watch renewal */
  autoRenewWatches: boolean;
}

/**
 * Default configuration
 */
const DEFAULT_CONFIG: DaemonConfig = {
  pubsubTopic: process.env.GMAIL_PUBSUB_TOPIC || '',
  renewalCheckInterval: 60 * 60 * 1000, // 1 hour
  pollingInterval: 5 * 60 * 1000, // 5 minutes
  autoRenewWatches: true,
};

/**
 * Daemon state
 */
let isRunning = false;
let renewalTimer: NodeJS.Timeout | null = null;
let pollingTimer: NodeJS.Timeout | null = null;
// Reentrancy guard: a poll cycle over many accounts can outlast the interval;
// without this, setInterval would stack overlapping cycles and double-sync.
let isPolling = false;
const imapCollectors = new Map<number, ImapCollector>();
let daemonController: AbortController | null = null;
let pollingWork: Promise<void> | null = null;
let renewalWork: Promise<void> | null = null;
let shutdownWork: Promise<void> | null = null;

/**
 * Process a push notification from Gmail
 */
export async function processPushNotification(
  accountEmail: string,
  historyId: string,
  messageData?: string
): Promise<{ success: boolean; emailsSynced: number; error?: string }> {
  const db = getDatabase();

  log.info('Processing push notification', { accountEmail, historyId });

  // Find account by email
  const account = db.prepare("SELECT * FROM accounts WHERE backend='gmail-api' AND email = ? AND is_active = 1")
    .get(accountEmail) as AccountRow | undefined;

  if (!account || isAccountDisconnected(account.id)) {
    log.warn('Account not found for push notification', { accountEmail });
    return { success: false, emailsSynced: 0, error: 'Account not found' };
  }

  // Log the notification
  const logId = logPushNotification(account.id, historyId, messageData);

  try {
    const sync = createGmailSync(async () => {
      const client = await getProviderClientForAccount(account.id);
      if (!client.gmail) throw new Error('Expected Gmail account');
      return client.gmail;
    }, account.id);

    // Notifications only wake the collector; its durable mailbox cursor owns progress.
    const result = await sync.run();

    // Mark notification as processed
    markPushNotificationProcessed(logId, true);

    const emailsSynced = result.messagesAdded + result.labelsChanged;
    log.info('Push notification processed', {
      accountEmail,
      emailsSynced,
      newHistoryId: result.newHistoryId,
    });

    return {
      success: true,
      emailsSynced,
    };
  } catch (error) {
    const errorMessage = safeDiagnostic(error);
    markPushNotificationProcessed(logId, false, errorMessage);

    log.error('Failed to process push notification', {
      accountEmail,
      error: errorMessage,
    });

    return {
      success: false,
      emailsSynced: 0,
      error: errorMessage,
    };
  }
}

/**
 * Renew expiring watches
 */
export async function renewExpiringWatches(pubsubTopic: string, signal?: AbortSignal): Promise<{
  renewed: number;
  failed: number;
  errors: string[];
}> {
  const expiringAccounts = getAccountsWithExpiringWatches().filter(account => !isAccountDisconnected(account.id));

  log.info('Checking for expiring watches', { count: expiringAccounts.length });

  let renewed = 0;
  let failed = 0;
  const errors: string[] = [];

  for (const account of expiringAccounts) {
    try {
      signal?.throwIfAborted();
      // Factory refreshes + persists tokens before we renew the watch.
      const client = await getProviderClientForAccount(account.id);
      signal?.throwIfAborted();
      if (!client.gmail) {
        errors.push(`${account.email}: not a Gmail account`);
        failed++;
        continue;
      }

      // Renew watch
      await startWatch(account.id, pubsubTopic, client.gmail);

      log.info('Watch renewed', { email: account.email });
      renewed++;
    } catch (error) {
      const errorMessage = safeDiagnostic(error);
      errors.push(`${account.email}: ${errorMessage}`);
      failed++;

      log.error('Failed to renew watch', {
        email: account.email,
        error: errorMessage,
      });
    }
  }

  return { renewed, failed, errors };
}

/**
 * Poll accounts without push notifications
 */
export async function pollNonPushAccounts(signal?: AbortSignal): Promise<{
  polled: number;
  emailsSynced: number;
  errors: string[];
}> {
  const db = getDatabase();
  const pushEnabledIds = new Set(
    getAccountsWithPushEnabled().map((a) => a.id)
  );

  // Incomplete backfills/history pages keep polling even with push enabled.
  // A notification receipt never certifies that a bounded run caught up.
  const accounts = (db.prepare(`
    SELECT a.*, json_extract(c.cursor_json, '$.phase') AS gmail_phase,
      EXISTS(SELECT 1 FROM sync_quarantine q WHERE q.account_id=a.id AND q.status='retry') AS retry_pending,
      EXISTS(SELECT 1 FROM sync_schedule s WHERE s.account_id=a.id AND (s.failure_count>0 OR s.resume_requested=1)) AS failure_pending FROM accounts a
    LEFT JOIN sync_cursors c ON c.account_id=a.id AND c.folder_id='gmail:mailbox'
    WHERE a.is_active = 1 AND a.provider = ? AND a.backend = 'gmail-api'
  `).all(EmailProvider.GMAIL) as Array<AccountRow & { gmail_phase?: string; retry_pending: number; failure_pending: number }>)
    .filter(a => !isAccountDisconnected(a.id) && a.access_token && a.refresh_token && (!pushEnabledIds.has(a.id) || a.gmail_phase !== 'ready' || a.retry_pending === 1 || a.failure_pending === 1));

  // Most recently active mailboxes first, so they refresh before idle ones
  // when a cycle can't finish every account within the interval.
  const prioritized = prioritizeAccounts(accounts);

  log.info('Polling Gmail accounts without push', { count: prioritized.length });

  let polled = 0;
  let emailsSynced = 0;
  const errors: string[] = [];

  // Bounded concurrency so a large account set doesn't fan out unbounded API
  // calls; per-request 429/5xx backoff lives in the Gmail client itself.
  const results = await mapWithConcurrency(prioritized, async (account) => {
    signal?.throwIfAborted();
    const sync = createGmailSync(async () => {
      const client = await getProviderClientForAccount(account.id);
      signal?.throwIfAborted();
      if (!client.gmail) throw new Error('Expected Gmail account');
      return client.gmail;
    }, account.id);
    const result = await sync.run({ signal });

    return result.messagesAdded + result.labelsChanged;
  });

  results.forEach((r, i) => {
    if (r.ok) {
      polled++;
      emailsSynced += r.value;
    } else {
      errors.push(`${prioritized[i].email}: ${safeDiagnostic(r.error)}`);
      log.error('Polling failed', {
        email: prioritized[i].email,
        error: safeDiagnostic(r.error),
      });
    }
  });

  return { polled, emailsSynced, errors };
}

/**
 * Poll active Outlook accounts via Graph delta queries.
 *
 * Graph change-notifications (webhooks) require a public HTTPS endpoint plus
 * 3-day subscription renewal, which is infeasible for a self-hosted MCP. So
 * the "watch" model for Outlook is delta-polling: every active Outlook account
 * with usable credentials resumes its durable discovery/folder work on the polling
 * interval. No legacy account-wide deltaToken is required.
 */
export async function pollOutlookAccounts(signal?: AbortSignal): Promise<{
  polled: number;
  emailsSynced: number;
  errors: string[];
}> {
  const db = getDatabase();

  // Fresh and incomplete accounts participate; the adapter owns all folder checkpoints.
  const accounts = (db
    .prepare(`SELECT * FROM accounts WHERE is_active = 1 AND provider = ? AND backend = 'microsoft-graph'`)
    .all(EmailProvider.OUTLOOK) as AccountRow[]).filter((a) => !isAccountDisconnected(a.id) && a.access_token && a.refresh_token);

  const prioritized = prioritizeAccounts(accounts);

  log.info('Polling Outlook accounts (delta)', { count: prioritized.length });

  let polled = 0;
  let emailsSynced = 0;
  const errors: string[] = [];

  const results = await mapWithConcurrency(prioritized, async (account) => {
    signal?.throwIfAborted();
    const sync = createOutlookSync(async () => {
      const client = await getProviderClientForAccount(account.id);
      signal?.throwIfAborted();
      if (!client.outlook) throw new Error('Expected Outlook account');
      return client.outlook;
    }, account.id);
    const result = await sync.run({ signal });

    return result.messagesAdded + result.labelsChanged;
  });

  results.forEach((r, i) => {
    if (r.ok) {
      polled++;
      emailsSynced += r.value;
    } else {
      errors.push(`${prioritized[i].email}: ${safeDiagnostic(r.error)}`);
      log.error('Outlook poll failed', {
        email: prioritized[i].email,
        error: safeDiagnostic(r.error),
      });
    }
  });

  return { polled, emailsSynced, errors };
}

/**
 * Start the sync daemon
 */
export function startDaemon(config: Partial<DaemonConfig> = {}): void {
  if (isRunning) {
    log.warn('Daemon already running');
    return;
  }

  const finalConfig = { ...DEFAULT_CONFIG, ...config };
  for (const interval of [finalConfig.pollingInterval, finalConfig.renewalCheckInterval]) {
    if (!Number.isSafeInteger(interval) || interval < 1 || interval > 2_147_483_647) throw new RangeError('Invalid daemon interval');
  }

  log.info('Starting sync daemon', {
    renewalCheckInterval: finalConfig.renewalCheckInterval,
    pollingInterval: finalConfig.pollingInterval,
    autoRenewWatches: finalConfig.autoRenewWatches,
  });

  isRunning = true;
  daemonController = new AbortController();
  const { signal } = daemonController;

  const refreshCollectors = () => {
    const registered = new Set(listImapProfileIds().filter(id => !isAccountDisconnected(id)));
    for (const [id, collector] of imapCollectors) if (!registered.has(id)) {
      void collector.stop().catch(error => log.warn('IMAP collector stop failed', { accountId: id, error: safeDiagnostic(error) }));
    }
    for (const accountId of registered) {
      if (imapCollectors.has(accountId)) continue;
      const collector = startImapCollector(accountId,
        result => log.info('IMAP cycle completed', { accountId, messagesAdded: result.messagesAdded, caughtUp: result.caughtUp }),
        code => log.warn('IMAP cycle will retry', { accountId, code }));
      imapCollectors.set(accountId, collector);
      const cleanup = () => { if (imapCollectors.get(accountId) === collector) imapCollectors.delete(accountId); };
      void collector.done.then(cleanup, error => { cleanup(); log.warn('IMAP collector stopped', { accountId, error: safeDiagnostic(error) }); });
    }
  };
  refreshCollectors();

  // Watch renewal timer
  if (finalConfig.autoRenewWatches && finalConfig.pubsubTopic) {
    const renew = () => {
      if (signal.aborted || renewalWork) return;
      renewalWork = renewExpiringWatches(finalConfig.pubsubTopic, signal).then(() => undefined,
        error => { log.error('Watch renewal check failed', { error: safeDiagnostic(error) }); })
        .finally(() => { renewalWork = null; });
    };
    renewalTimer = setInterval(renew, finalConfig.renewalCheckInterval);
    renew();
  }

  // Polling timer for non-push accounts (Gmail without push + all Outlook).
  // Guarded against reentrancy: if a cycle is still running when the interval
  // fires, skip this tick rather than stacking overlapping syncs.
  pollingTimer = setInterval(() => {
    if (signal.aborted) return;
    try { refreshCollectors(); }
    catch (error) { log.error('IMAP registration refresh failed', { error: safeDiagnostic(error) }); }
    if (isPolling) {
      log.warn('Skipping poll cycle — previous cycle still running');
      return;
    }
    isPolling = true;
    // Both providers enter the same durable FIFO admission queue. A slow Gmail
    // cycle must not keep healthy Outlook accounts from entering that queue.
    pollingWork = Promise.allSettled([pollNonPushAccounts(signal), pollOutlookAccounts(signal)])
      .then(results => { for (const r of results) if (r.status === 'rejected') log.error('Polling failed', { error: safeDiagnostic(r.reason) }); })
      .finally(() => { isPolling = false; pollingWork = null; });
  }, finalConfig.pollingInterval);

  log.info('Sync daemon started');
}

/**
 * Stop the sync daemon
 */
export async function stopDaemon(): Promise<void> {
  if (shutdownWork) return shutdownWork;
  if (!isRunning) {
    log.warn('Daemon not running');
    return;
  }

  log.info('Stopping sync daemon');

  if (renewalTimer) {
    clearInterval(renewalTimer);
    renewalTimer = null;
  }

  if (pollingTimer) {
    clearInterval(pollingTimer);
    pollingTimer = null;
  }

  daemonController?.abort();
  shutdownWork = Promise.allSettled([
    ...[...imapCollectors.values()].map(collector => collector.stop()), pollingWork, renewalWork,
  ]).then(() => {
    imapCollectors.clear(); daemonController = null; isPolling = false; isRunning = false;
    log.info('Sync daemon stopped');
  }).finally(() => { shutdownWork = null; });
  return shutdownWork;
}

/**
 * Check if daemon is running
 */
export function isDaemonRunning(): boolean {
  return isRunning;
}
