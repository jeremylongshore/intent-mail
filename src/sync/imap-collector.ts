import { requireIngestionPolicy, DisclosureDeniedError } from '../security/content-policy.js';
import type { ImapFlow } from 'imapflow';
import { connectImapSession } from '../connectors/imap-session.js';
import { syncImapAccount, type ImapSyncResult } from '../connectors/imap-sync.js';
import { getImapProfile } from '../storage/services/imap-profile.js';
import { getAccountById } from '../storage/services/account-storage.js';
import { AccessDeniedError, hasAccessContext, requireAccess } from '../security/access.js';
import { SecretUnavailableError } from '../security/secret-source.js';

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

/** IDLE accelerates one folder; the deadline polls every selected folder and servers without IDLE. */
export async function waitForImapChange(client: ImapFlow, milliseconds: number, signal: AbortSignal, folder = 'INBOX'): Promise<void> {
  if (signal.aborted || milliseconds <= 0) return;
  if (!client.capabilities.has('IDLE')) return delay(milliseconds, signal);
  const lock = await client.getMailboxLock(folder, { readOnly: true });
  let finish: () => void = () => undefined;
  let timer: NodeJS.Timeout | undefined;
  let idle: Promise<boolean | undefined> | undefined;
  const closed = () => finish();
  const aborted = () => { client.close(); finish(); };
  try {
    await new Promise<void>(resolve => {
      finish = resolve;
      client.once('exists', closed); client.once('flags', closed); client.once('expunge', closed); client.once('close', closed);
      signal.addEventListener('abort', aborted, { once: true });
      timer = setTimeout(finish, milliseconds);
      if (signal.aborted) { aborted(); return; }
      idle = client.idle();
      idle.then(closed, closed);
    });
  } finally {
    clearTimeout(timer); client.removeListener('exists', closed); client.removeListener('close', closed);
    client.removeListener('flags', closed); client.removeListener('expunge', closed);
    signal.removeEventListener('abort', aborted);
    try { if (client.usable) await client.noop(); await idle?.catch(() => false); }
    finally { lock.release(); }
  }
}

export interface ImapCollector {
  stop(): Promise<void>;
  done: Promise<void>;
}

/** Serial per-account collection; partial backfill continues immediately, failures wait before retry. */
export function startImapCollector(accountId: number, onResult: (result: ImapSyncResult) => void = () => undefined,
  onError: (code: string) => void = () => undefined): ImapCollector {
  const controller = new AbortController();
  const { signal } = controller;
  let client: ImapFlow | undefined;
  const done = (async () => {
    while (!signal.aborted) {
      const started = Date.now();
      let interval = 60_000;
      try {
        if (hasAccessContext()) requireAccess('read', 'sync');
        const profile = getImapProfile(accountId);
        if (!profile || !getAccountById(accountId)?.isActive) return;
        interval = profile.options.pollingInterval;
        const result = await syncImapAccount(accountId, { signal });
        onResult(result);
        if (signal.aborted) return;
        if (result.coverage.some(f => f.status === 'failed')) { onError('IMAP_COLLECTOR_RETRY'); await delay(interval, signal); continue; }
        if (!result.caughtUp) { await delay(10, signal); continue; }
        const folder = result.coverage.find(f => f.folderId === 'INBOX' && f.selected)?.folderId
          ?? result.coverage.find(f => f.selected && f.status === 'complete')?.folderId;
        if (!folder) { await delay(interval, signal); continue; }
        requireIngestionPolicy(accountId);
        client = await connectImapSession(profile.connection);
        await waitForImapChange(client, Math.max(0, started + interval - Date.now()), signal, folder);
      } catch (error) {
        if (error instanceof DisclosureDeniedError) { onError('IMAP_COLLECTOR_POLICY_DENIED'); throw error; }
        if (error instanceof AccessDeniedError) { onError('IMAP_COLLECTOR_ACCESS_DENIED'); return; }
        if (error instanceof SecretUnavailableError) { onError('IMAP_COLLECTOR_SECRET_UNAVAILABLE'); return; }
        if (!signal.aborted) { onError('IMAP_COLLECTOR_RETRY'); await delay(interval, signal); }
      } finally {
        try { if (client?.usable) await client.logout(); } catch { /* Always close. */ }
        client?.close(); client = undefined;
      }
    }
  })();
  return { done, stop: async () => { controller.abort(); client?.close(); await done; } };
}
