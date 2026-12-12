/** Explicitly consented, bounded live sync. Its private receipt is not a loss/soak qualification. */
import { constants, openSync, closeSync, writeSync, ftruncateSync, fsyncSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { requireAccess, requireAccount, AccessDeniedError } from '../security/access.js';
import { requireConsent } from '../security/oauth-consent.js';
import { requireIngestionPolicy } from '../security/content-policy.js';
import { safePublicError } from '../security/diagnostics.js';
import { assertPrivateStatePath } from '../storage/private-state.js';
import { getAccountById } from '../storage/services/account-storage.js';
import { getProviderClientForAccount } from '../connectors/provider-client.js';
import { GmailSync } from '../connectors/gmail/sync.js';
import { OutlookSync } from '../connectors/outlook/sync.js';
import { syncImapAccount } from '../connectors/imap-sync.js';
import { accountHealth } from './health.js';

const schema = z.object({ accountId: z.number().int().positive(), receipt: z.string().min(1),
  consentReference: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{5,127}$/),
  maxMessages: z.number().int().min(1).max(100).default(10),
  maxElapsedMs: z.number().int().min(1000).max(60000).default(30000),
}).strict();
export type ProviderSmokeInput = z.input<typeof schema>;
function authority(accountId: number) {
  const grant = requireAccess('read', 'sync'); requireAccount(accountId);
  // This entry point intentionally accepts only a dedicated collection credential.
  if (grant.capabilities.some(cap => cap !== 'read' && cap !== 'sync')) throw new AccessDeniedError();
  requireIngestionPolicy(accountId);
}
export async function providerSmoke(input: ProviderSmokeInput) {
  const request = schema.parse(input); authority(request.accountId);
  const account = getAccountById(request.accountId); if (!account?.isActive) throw new AccessDeniedError();
  if (account.backend !== 'imap' && requireConsent(account.id).profile !== 'archive') throw new AccessDeniedError();
  const path = assertPrivateStatePath(request.receipt);
  const directory = assertPrivateStatePath(dirname(path), true);
  // Reserve a new owned file before contacting the provider. Never overwrite an old receipt.
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  const base = { kind: 'consented-live-provider-smoke', schemaVersion: 1, accountId: account.id, backend: account.backend,
    consentReference: request.consentReference, startedAt: Date.now(),
    limits: { maxMessages: request.maxMessages, maxElapsedMs: request.maxElapsedMs },
    qualification: 'One bounded native read-only collection turn; local archive and cursors may advance',
    lossOrSoakVerified: false, providerWriteObservation: 'not-traced', syntheticReplayEvidence: false };
  const persist = (receipt: object) => {
    ftruncateSync(fd, 0); writeSync(fd, JSON.stringify(receipt) + '\n', 0, 'utf8'); fsyncSync(fd);
    const dir = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(dir); } finally { closeSync(dir); }
  };
  try {
    const options = { maxMessages: request.maxMessages, maxPages: 10, maxElapsedMs: request.maxElapsedMs };
    const result = account.backend === 'imap' ? await syncImapAccount(account.id, options)
      : account.backend === 'gmail-api' ? await new GmailSync(async () => (await getProviderClientForAccount(account.id, 'read')).gmail!, account.id).run(options)
      : await new OutlookSync(async () => (await getProviderClientForAccount(account.id, 'read')).outlook!, account.id).run(options);
    authority(account.id);
    const health = accountHealth(account.id);
    const receipt = { ...base, finishedAt: Date.now(), outcome: result.caughtUp ? 'caught-up-at-observation' : 'incomplete',
      messagesProcessed: result.messagesProcessed, messagesAdded: result.messagesAdded, sourceRemovalsObserved: result.messagesDeleted,
      coverage: { state: health.coverage.state, phase: health.coverage.phase, folders: health.coverage.folders },
      diagnosticCodes: health.diagnostics.map(item => item.code) };
    persist(receipt); return receipt;
  } catch (error) {
    const safe = safePublicError(error);
    persist({ ...base, finishedAt: Date.now(), outcome: 'failed', diagnostic: safe.message });
    throw safe;
  } finally { closeSync(fd); }
}
