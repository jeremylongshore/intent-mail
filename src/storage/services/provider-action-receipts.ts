import { guardStorageCapability, guardResource } from '../../security/storage-scope.js';
import { getDatabase } from '../database.js';

export type ProviderActionOperation = 'flag' | 'mark_read' | 'move' | 'archive' | 'unsubscribe' | 'rollback' | 'rule_action';
export type ProviderActionState = 'started' | 'provider_succeeded' | 'complete' | 'failed' | 'local_sync_failed' | 'compensation_failed';
export interface ProviderActionReceipt {
  id: number;
  accountId: number;
  emailId: number;
  provider: 'gmail' | 'outlook' | 'imap';
  operation: ProviderActionOperation;
  parentReceiptId: number | null;
  state: ProviderActionState;
  errorCode: string | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}
export interface ProviderActionSnapshot { flags: string[]; labels: string[] }
export interface ProviderActionForRollback extends ProviderActionReceipt { beforeState: ProviderActionSnapshot; afterState: ProviderActionSnapshot | null; providerMessageId: string }
interface ReceiptRow { id: number; account_id: number; email_id: number; provider: ProviderActionReceipt['provider']; operation: ProviderActionOperation; state: ProviderActionState; parent_receipt_id: number | null; before_state: string; after_state: string | null; error_code: string | null; created_at: number; updated_at: number; completed_at: number | null }
const knownCodes = new Set(['ACCESS_DENIED', 'CAPABILITY_UNAVAILABLE', 'OAUTH_CONSENT_DENIED', 'OAUTH_REAUTHORIZE_REQUIRED', 'ACTION_FAILED', 'ACTION_STALE_STATE', 'LOCAL_STATE_CONFLICT', 'COMPENSATION_FAILED']);
function map(row: ReceiptRow): ProviderActionReceipt {
  return { id: row.id, accountId: row.account_id, emailId: row.email_id, provider: row.provider, operation: row.operation,
    parentReceiptId: row.parent_receipt_id, state: row.state, errorCode: row.error_code, createdAt: row.created_at, updatedAt: row.updated_at, completedAt: row.completed_at };
}
function safeCode(error: unknown): string {
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : '';
  return knownCodes.has(code) ? code : 'ACTION_FAILED';
}
function transition(id: number, from: ProviderActionState[], to: ProviderActionState, errorCode: string | null = null): void {
  guardStorageCapability('write');
  if (!Number.isSafeInteger(id) || id < 1 || !from.length) throw new Error('Invalid action receipt transition');
  const placeholders = from.map(() => '?').join(',');
  const now = Date.now();
  const result = getDatabase().prepare(`UPDATE provider_action_receipts SET state=?, error_code=?, updated_at=?,
    completed_at=CASE WHEN ? IN ('complete','failed','local_sync_failed','compensation_failed') THEN ? ELSE NULL END
    WHERE id=? AND state IN (${placeholders})`).run(to, errorCode, now, to, now, id, ...from);
  if (result.changes !== 1) throw new Error('Action receipt state changed; inspect the existing receipt');
}

/** Persist the attempt before a provider request so process death is visible as `started`. */
export function startProviderActionReceipt(emailId: number, operation: ProviderActionOperation, beforeState: ProviderActionSnapshot = { flags: [], labels: [] }, parentReceiptId: number | null = null): ProviderActionReceipt {
  guardStorageCapability('write'); guardResource('email', emailId);
  const db = getDatabase();
  const email = db.prepare(`SELECT e.account_id, a.provider FROM emails e JOIN accounts a ON a.id=e.account_id WHERE e.id=?`).get(emailId) as
    { account_id: number; provider: ProviderActionReceipt['provider'] } | undefined;
  if (!email || !['gmail', 'outlook', 'imap'].includes(email.provider)) throw new Error('Email account is unavailable');
  const now = Date.now();
  const result = db.prepare(`INSERT INTO provider_action_receipts (account_id,email_id,provider,operation,state,parent_receipt_id,before_state,created_at,updated_at)
    VALUES (?,?,?,?, 'started',?,?,?,?)`).run(email.account_id, emailId, email.provider, operation, parentReceiptId, JSON.stringify(beforeState), now, now);
  return map(db.prepare('SELECT * FROM provider_action_receipts WHERE id=?').get(Number(result.lastInsertRowid)) as ReceiptRow);
}

export function providerActionSucceeded(id: number): void {
  transition(id, ['started'], 'provider_succeeded');
}
export function completeProviderAction(id: number, afterState?: ProviderActionSnapshot): void {
  guardStorageCapability('write');
  const result = getDatabase().prepare(`UPDATE provider_action_receipts SET state='complete',after_state=?,error_code=NULL,updated_at=?,completed_at=?
    WHERE id=? AND state='provider_succeeded'`).run(afterState === undefined ? null : JSON.stringify(afterState), Date.now(), Date.now(), id);
  if (result.changes !== 1) throw new Error('Action receipt state changed; inspect the existing receipt');
}

export function failProviderCompensation(id: number, error: unknown): void {
  transition(id, ['started', 'provider_succeeded'], 'compensation_failed', safeCode(error));
}

/** Read the private before/after snapshot only for an authorized rollback execution. */
export function getProviderActionForRollback(id: number): ProviderActionForRollback | null {
  guardStorageCapability('read');
  const owner = getDatabase().prepare('SELECT email_id FROM provider_action_receipts WHERE id=?').get(id) as { email_id: number } | undefined;
  if (!owner) return null;
  guardResource('email', owner.email_id);
  const row = getDatabase().prepare(`SELECT r.*,e.provider_message_id FROM provider_action_receipts r
    JOIN emails e ON e.id=r.email_id WHERE r.id=?`).get(id) as (ReceiptRow & { provider_message_id: string }) | undefined;
  if (!row) return null;
  const receipt = map(row);
  let beforeState: ProviderActionSnapshot; let afterState: ProviderActionSnapshot | null;
  try { beforeState = JSON.parse(row.before_state) as ProviderActionSnapshot; afterState = row.after_state ? JSON.parse(row.after_state) as ProviderActionSnapshot : null; }
  catch { return null; }
  return { ...receipt, beforeState, afterState, providerMessageId: row.provider_message_id };
}

export function startProviderRollbackReceipt(parentReceiptId: number, currentState: ProviderActionSnapshot): ProviderActionReceipt {
  const parent = getProviderActionForRollback(parentReceiptId);
  if (!parent || parent.state !== 'complete' || !parent.afterState || parent.operation === 'rollback' || parent.operation === 'rule_action') {
    throw Object.assign(new Error('Provider action cannot be rolled back'), { code: 'COMPENSATION_FAILED' });
  }
  return startProviderActionReceipt(parent.emailId, 'rollback', currentState, parent.id);
}
export function failProviderAction(id: number, error: unknown): void {
  const row = getDatabase().prepare('SELECT state FROM provider_action_receipts WHERE id=?').get(id) as { state: ProviderActionState } | undefined;
  if (!row) throw new Error('Action receipt is unavailable');
  if (row.state === 'started') transition(id, ['started'], 'failed', safeCode(error));
  else if (row.state === 'provider_succeeded') transition(id, ['provider_succeeded'], 'local_sync_failed', safeCode(error));
}

/** Read-only metadata for an authorized message; never includes provider IDs or content. */
export function listProviderActionReceipts(emailId: number, limit = 25): ProviderActionReceipt[] {
  guardStorageCapability('read'); guardResource('email', emailId);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Receipt limit must be between 1 and 100');
  return (getDatabase().prepare('SELECT * FROM provider_action_receipts WHERE email_id=? ORDER BY id DESC LIMIT ?').all(emailId, limit) as ReceiptRow[]).map(map);
}
