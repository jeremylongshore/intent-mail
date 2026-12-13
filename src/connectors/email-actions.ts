/**
 * Email action service — the single implementation of the inbox write verbs,
 * shared by the individual MCP tools (mail_flag / mail_move) and the
 * consolidated mail_action tool, so action logic lives in exactly one place.
 *
 * Every action writes through to the provider (Gmail / Microsoft Graph) and
 * mirrors the change into the local store, returning the resulting ActionState
 * so callers (e.g. the live artifact) can patch a single row optimistically.
 */

import { getProviderClientForAccount } from './provider-client.js';
import {
  getEmailById,
  updateEmailFlagsIfUnchanged,
  updateEmailLabelsIfUnchanged,
} from '../storage/services/email-storage.js';
import { stageForDeletion } from '../storage/services/deletion-staging.js';
import { EmailFlag, Email } from '../types/email.js';
import { requireAccess, requireAccount } from '../security/access.js';
import { diagnosticError, safePublicError } from '../security/diagnostics.js';
import { getDatabase } from '../storage/database.js';
import { completeProviderAction, failProviderAction, failProviderCompensation, getProviderActionForRollback, providerActionSucceeded, startProviderActionReceipt, startProviderRollbackReceipt, type ProviderActionOperation, type ProviderActionSnapshot } from '../storage/services/provider-action-receipts.js';

/** The post-action state of an email row. */
export interface ActionState {
  emailId: number;
  provider: string;
  isRead: boolean;
  flagged: boolean;
  labels: string[];
  flags: EmailFlag[];
  staged: boolean;
  receiptId?: number;
}

export type EmailActionOperation = 'mark_read' | 'archive' | 'stage_delete' | 'flag' | 'move' | 'unsubscribe';
export interface EmailActionOptions { isRead?: boolean; flagged?: boolean; destination?: string }

/** Destinations that mean "remove from inbox" on Gmail. */
export const ARCHIVE_ALIASES: ReadonlySet<string> = new Set([
  'archive',
  'archived',
  'all mail',
  'allmail',
]);

function requireEmail(emailId: number): Email {
  const email = getEmailById(emailId);
  if (!email) {
    throw new Error(`Email with ID ${emailId} not found`);
  }
  return email;
}

/** Provider effects must remain protected when reached through non-MCP callers. */
function requireWriteForEmail(email: Email): void {
  requireAccess('write');
  requireAccount(email.accountId);
}

interface StoredActionState { flags: string; labels: string }

function stateOf(email: Email, provider: string, staged = false, receiptId?: number): ActionState {
  return {
    emailId: email.id,
    provider,
    isRead: email.flags.includes(EmailFlag.SEEN),
    flagged: email.flags.includes(EmailFlag.FLAGGED),
    labels: email.labels,
    flags: email.flags,
    staged,
    ...(receiptId === undefined ? {} : { receiptId }),
  };
}

/** Build a no-write preview. Authorization is still checked as for the requested write. */
export function previewEmailAction(emailId: number, operation: EmailActionOperation, options: EmailActionOptions = {}): ActionState {
  const email = requireEmail(emailId); requireWriteForEmail(email);
  const account = getDatabase().prepare('SELECT provider FROM accounts WHERE id=?').get(email.accountId) as { provider: string } | undefined;
  if (!account) throw diagnosticError('ACCOUNT_UNAVAILABLE');
  const flags = new Set(email.flags); let labels = email.labels; let staged = false;
  if (operation === 'mark_read') { if (options.isRead === false) flags.delete(EmailFlag.SEEN); else flags.add(EmailFlag.SEEN); }
  if (operation === 'flag') { if (options.flagged === false) flags.delete(EmailFlag.FLAGGED); else flags.add(EmailFlag.FLAGGED); }
  if (operation === 'archive' || operation === 'unsubscribe' || operation === 'move' && ARCHIVE_ALIASES.has((options.destination ?? '').trim().toLowerCase())) {
    if (account.provider === 'gmail') labels = labels.filter(label => label !== 'INBOX');
  } else if (operation === 'move' && account.provider === 'gmail' && options.destination) {
    labels = [...new Set([...labels, options.destination])];
  }
  if (operation === 'stage_delete') staged = true;
  return stateOf({ ...email, flags: [...flags], labels }, account.provider, staged);
}

/** Shared dispatcher for individual and bounded batch action tools. */
export async function performEmailAction(emailId: number, operation: EmailActionOperation, options: EmailActionOptions = {}): Promise<ActionState> {
  switch (operation) {
    case 'mark_read': return markReadAction(emailId, options.isRead ?? true);
    case 'archive': return archiveAction(emailId);
    case 'flag': return flagAction(emailId, options.flagged ?? true);
    case 'move': if (!options.destination) throw diagnosticError('MOVE_DESTINATION_REQUIRED'); return moveAction(emailId, options.destination);
    case 'stage_delete': return stageDeleteAction(emailId);
    case 'unsubscribe': return unsubscribeAction(emailId);
  }
}

async function runProviderAction(email: Email, operation: ProviderActionOperation, apply: (client: Awaited<ReturnType<typeof getProviderClientForAccount>>) => Promise<void>, commitLocal: (expected: StoredActionState, client: Awaited<ReturnType<typeof getProviderClientForAccount>>) => void | boolean = () => undefined) {
  // Derive the compare-and-set token from the same row version used to compute
  // the proposed next state. A newer DB state therefore cannot be overwritten.
  const expected = { flags: email.flags.join(','), labels: JSON.stringify(email.labels) };
  const beforeState: ProviderActionSnapshot = { flags: email.flags, labels: email.labels };
  const receipt = startProviderActionReceipt(email.id, operation, beforeState);
  let providerSucceeded = false;
  try {
    const client = await getProviderClientForAccount(email.accountId, 'flags');
    requireWriteForEmail(email); // Revalidate after token refresh and immediately before the provider effect.
    await apply(client);
    providerActionSucceeded(receipt.id);
    providerSucceeded = true;
    if (commitLocal(expected, client) === false) throw diagnosticError('ACTION_STALE_STATE');
    const after = getEmailById(email.id);
    if (!after) throw diagnosticError('ACTION_STALE_STATE');
    completeProviderAction(receipt.id, { flags: after.flags, labels: after.labels });
    return { client, receiptId: receipt.id };
  } catch (error) {
    const publicFailure = safePublicError(error);
    const stale = error instanceof Error && 'code' in error && error.code === 'ACTION_STALE_STATE';
    const failure = providerSucceeded ? (stale ? error : diagnosticError('LOCAL_STATE_CONFLICT'))
      : 'code' in publicFailure && publicFailure.code === 'OPERATION_FAILED' ? diagnosticError('ACTION_FAILED') : publicFailure;
    try { failProviderAction(receipt.id, failure); } catch { /* retain the primary safe provider/local error */ }
    throw Object.assign(failure, { receiptId: receipt.id });
  }
}

/** Compensate a completed, reversible provider action and record its own receipt. */
export async function rollbackProviderAction(receiptId: number, dryRun = false): Promise<ActionState> {
  requireAccess('write');
  const original = getProviderActionForRollback(receiptId);
  if (!original || original.state !== 'complete' || !original.afterState) throw diagnosticError('COMPENSATION_FAILED');
  const email = requireEmail(original.emailId); requireWriteForEmail(email);
  const account = getDatabase().prepare('SELECT provider FROM accounts WHERE id=?').get(email.accountId) as { provider: string } | undefined;
  if (!account) throw diagnosticError('ACCOUNT_UNAVAILABLE');
  const current: ProviderActionSnapshot = { flags: email.flags, labels: email.labels };
  const before = original.beforeState; const after = original.afterState;
  if (dryRun) return stateOf({ ...email, flags: before.flags as EmailFlag[], labels: before.labels }, account.provider, false);

  const attempt = startProviderRollbackReceipt(receiptId, current);
  try {
    if (JSON.stringify(current.flags) !== JSON.stringify(after.flags) || JSON.stringify(current.labels) !== JSON.stringify(after.labels)) throw diagnosticError('ACTION_STALE_STATE');
    const client = await getProviderClientForAccount(email.accountId, 'flags');
    requireWriteForEmail(email);
    if (client.provider === 'gmail') {
      if (original.operation === 'flag') {
        const wasFlagged = before.flags.includes(EmailFlag.FLAGGED); const isFlagged = after.flags.includes(EmailFlag.FLAGGED);
        if (wasFlagged !== isFlagged) await client.gmail!.modifyMessageLabels(email.providerMessageId, wasFlagged ? ['STARRED'] : undefined, wasFlagged ? undefined : ['STARRED']);
      } else if (original.operation === 'mark_read') {
        const wasRead = before.flags.includes(EmailFlag.SEEN); const isRead = after.flags.includes(EmailFlag.SEEN);
        if (wasRead !== isRead) await client.gmail!.modifyMessageLabels(email.providerMessageId, wasRead ? undefined : ['UNREAD'], wasRead ? ['UNREAD'] : undefined);
      } else if (['move', 'archive', 'unsubscribe'].includes(original.operation)) {
        const addLabels = before.labels.filter(label => !after.labels.includes(label));
        const removeLabels = after.labels.filter(label => !before.labels.includes(label));
        if (addLabels.length || removeLabels.length) await client.gmail!.modifyMessageLabels(email.providerMessageId, addLabels, removeLabels);
      } else throw diagnosticError('COMPENSATION_FAILED');
    } else if (client.provider === 'outlook') {
      if (original.operation === 'flag') {
        const wasFlagged = before.flags.includes(EmailFlag.FLAGGED); const isFlagged = after.flags.includes(EmailFlag.FLAGGED);
        if (wasFlagged !== isFlagged) {
          if (wasFlagged) await client.outlook!.setFlag(email.providerMessageId);
          else await client.outlook!.clearFlag(email.providerMessageId);
        }
      } else if (original.operation === 'mark_read') {
        const wasRead = before.flags.includes(EmailFlag.SEEN); const isRead = after.flags.includes(EmailFlag.SEEN);
        if (wasRead !== isRead) await client.outlook!.setRead(email.providerMessageId, wasRead);
      } else throw diagnosticError('COMPENSATION_FAILED');
    } else throw diagnosticError('COMPENSATION_FAILED');

    providerActionSucceeded(attempt.id);
    const db = getDatabase();
    db.transaction(() => {
      if (!updateEmailFlagsIfUnchanged(email.id, email.flags.join(','), before.flags as EmailFlag[]) ||
          !updateEmailLabelsIfUnchanged(email.id, JSON.stringify(email.labels), before.labels)) throw diagnosticError('ACTION_STALE_STATE');
    }).immediate();
    const restored = getEmailById(email.id);
    if (!restored) throw diagnosticError('ACTION_STALE_STATE');
    completeProviderAction(attempt.id, { flags: restored.flags, labels: restored.labels });
    return stateOf(restored, client.provider, false, attempt.id);
  } catch (error) {
    const safe = safePublicError(error);
    try { failProviderCompensation(attempt.id, safe); } catch { /* preserve the primary compensation result */ }
    throw Object.assign(safe, { receiptId: attempt.id });
  }
}

/** Flag or unflag for follow-up. */
export async function flagAction(emailId: number, flagged: boolean): Promise<ActionState> {
  const email = requireEmail(emailId);
  requireWriteForEmail(email);
  const flags = new Set(email.flags);
  if (flagged) flags.add(EmailFlag.FLAGGED);
  else flags.delete(EmailFlag.FLAGGED);
  const newFlags = Array.from(flags);
  const { client, receiptId } = await runProviderAction(email, 'flag', async client => {
    if (client.provider === 'outlook') {
      if (flagged) await client.outlook!.setFlag(email.providerMessageId);
      else await client.outlook!.clearFlag(email.providerMessageId);
    } else await client.gmail!.modifyMessageLabels(email.providerMessageId, flagged ? ['STARRED'] : undefined, flagged ? undefined : ['STARRED']);
  }, expected => updateEmailFlagsIfUnchanged(emailId, expected.flags, newFlags));
  return stateOf({ ...email, flags: newFlags }, client.provider, false, receiptId);
}

/** Mark read or unread. */
export async function markReadAction(emailId: number, isRead: boolean): Promise<ActionState> {
  const email = requireEmail(emailId);
  requireWriteForEmail(email);
  const flags = new Set(email.flags);
  if (isRead) flags.add(EmailFlag.SEEN);
  else flags.delete(EmailFlag.SEEN);
  const newFlags = Array.from(flags);
  const { client, receiptId } = await runProviderAction(email, 'mark_read', async client => {
    if (client.provider === 'outlook') await client.outlook!.setRead(email.providerMessageId, isRead);
    else await client.gmail!.modifyMessageLabels(email.providerMessageId, isRead ? undefined : ['UNREAD'], isRead ? ['UNREAD'] : undefined);
  }, expected => updateEmailFlagsIfUnchanged(emailId, expected.flags, newFlags));
  return stateOf({ ...email, flags: newFlags }, client.provider, false, receiptId);
}

/** Move to a folder (Outlook) or relabel (Gmail). */
export async function moveAction(emailId: number, destination: string): Promise<ActionState> {
  const email = requireEmail(emailId);
  requireWriteForEmail(email);
  const isArchive = ARCHIVE_ALIASES.has(destination.trim().toLowerCase());
  const { client, receiptId } = await runProviderAction(email, 'move', async client => {
    if (client.provider === 'outlook') await client.outlook!.moveMessage(email.providerMessageId, destination);
    else if (isArchive) await client.gmail!.modifyMessageLabels(email.providerMessageId, undefined, ['INBOX']);
    else await client.gmail!.modifyMessageLabels(email.providerMessageId, [destination], undefined);
  }, (expected, client) => {
    if (client.provider === 'outlook') return true;
    const labels = isArchive ? email.labels.filter(label => label !== 'INBOX') : [...new Set([...email.labels, destination])];
    return updateEmailLabelsIfUnchanged(emailId, expected.labels, labels);
  });
  return stateOf(requireEmail(emailId), client.provider, false, receiptId);
}

/** Archive (Outlook Archive folder / Gmail remove-from-inbox). */
export async function archiveAction(emailId: number, operation: 'archive' | 'unsubscribe' = 'archive'): Promise<ActionState> {
  const email = requireEmail(emailId);
  requireWriteForEmail(email);
  const { client, receiptId } = await runProviderAction(email, operation, async client => {
    if (client.provider === 'outlook') await client.outlook!.archiveMessage(email.providerMessageId);
    else await client.gmail!.modifyMessageLabels(email.providerMessageId, undefined, ['INBOX']);
  }, (expected, client) => client.provider === 'outlook' ? true
    : updateEmailLabelsIfUnchanged(emailId, expected.labels, email.labels.filter(label => label !== 'INBOX')));
  return stateOf(requireEmail(emailId), client.provider, false, receiptId);
}

/**
 * Stage for deletion (phase 1 of the two-phase delete). Nothing is removed
 * from the provider; the email is recorded for a later mail_commit_deletions.
 */
export function stageDeleteAction(emailId: number): ActionState {
  const email = requireEmail(emailId);
  requireWriteForEmail(email);
  const result = stageForDeletion([emailId]);
  if (result.errors.length > 0) {
    throw new Error(result.errors[0].error);
  }
  return stateOf(email, 'local', true);
}

/**
 * Unsubscribe (best-effort): archive the message so the sender drops out of
 * the inbox. Header-based List-Unsubscribe execution is a tracked follow-up;
 * this keeps the inbox clean without making an unverified outbound request.
 */
export async function unsubscribeAction(emailId: number): Promise<ActionState> {
  return archiveAction(emailId, 'unsubscribe');
}
