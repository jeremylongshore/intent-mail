import { createHash, randomUUID } from 'node:crypto';
import { requireAccess, requireAccount } from '../../security/access.js';
import { diagnosticError } from '../../security/diagnostics.js';
import { getDatabase } from '../database.js';

interface Receipt {
  id: string;
  state: 'review'|'unknown'|'accepted'|'sent_copy';
  expires_at: number;
}
export function sendDigest(account: number, provider: string, from: string, content: object) {
  return createHash('sha256').update(JSON.stringify([1, account, provider, from, content])).digest('hex');
}

export function prepareSubmission(account: number, digest: string, draftKey = digest): Receipt {
  requireAccount(account);
  const grant = requireAccess('send');
  const db = getDatabase();
  return db.transaction(() => {
    const prior = db.prepare('SELECT * FROM send_outbox WHERE account_id=? AND draft_key=?')
      .get(account,draftKey) as (Receipt & {grant_id: string; digest:string}) | undefined;
    if (prior && prior.state !== 'review') throw diagnosticError('SEND_ALREADY_ATTEMPTED');
    if (prior && prior.expires_at > Date.now()) {
      if (prior.grant_id !== grant.id) throw diagnosticError('SEND_REVIEW_CONFLICT');
      if (prior.digest === digest) return {id:prior.id,state:prior.state,expires_at:prior.expires_at};
    }
    if (prior) db.prepare("DELETE FROM send_outbox WHERE id=? AND state='review'").run(prior.id);
    const id = randomUUID();
    const expires = Math.min(grant.expiresAt,Date.now()+600000);
    db.prepare("INSERT INTO send_outbox(id,account_id,grant_id,draft_key,digest,state,expires_at) VALUES(?,?,?,?,?,'review',?)")
      .run(id,account,grant.id,draftKey,digest,expires);
    return {id,state:'review' as const,expires_at:expires};
  }).immediate();
}

export function currentSubmissionReview(account: number, provider: string, reviewId: string, digest: string) {
  requireAccount(account);
  requireAccess('draft','send');
  const row = getDatabase().prepare(`SELECT provider_draft_id,provider_revision FROM draft_review_versions
    WHERE id=? AND account_id=? AND provider=? AND submission_digest=? AND state='current'`)
    .get(reviewId,account,provider,digest) as {provider_draft_id:string;provider_revision:string}|undefined;
  if (!row) throw diagnosticError('SEND_REVIEW_CONFLICT');
  return row;
}

/** Commit ambiguity before giving any bytes to a transport. A crash leaves no replayable submission. */
export function beginSubmission(account: number, digest: string, id: string, binding?: {provider:string; reviewId:string; digest:string}) {
  requireAccount(account);
  const grant = requireAccess('send');
  const now = Date.now();
  const db = getDatabase();
  db.transaction(() => {
    if (binding) currentSubmissionReview(account,binding.provider,binding.reviewId,binding.digest);
    const changed = db.prepare(`UPDATE send_outbox SET state='unknown',attempted_at=?
      WHERE id=? AND account_id=? AND grant_id=? AND digest=? AND state='review' AND expires_at>?`)
      .run(now,id,account,grant.id,digest,now);
    if (changed.changes !== 1) throw diagnosticError('SEND_REVIEW_CONFLICT');
  }).immediate();
}

export function acceptSubmission(account: number, id: string, sentCopyId?: string) {
  getDatabase().prepare(`UPDATE send_outbox SET state=?,accepted_at=?,sent_copy_id=?
    WHERE id=? AND account_id=? AND state='unknown'`).run(sentCopyId ? 'sent_copy' : 'accepted', Date.now(), sentCopyId ?? null, id, account);
}

export function submissionReceipt(account: number, id: string) {
  requireAccount(account);
  const grant = requireAccess('send');
  const row = getDatabase().prepare(`SELECT state,sent_copy_id FROM send_outbox
    WHERE account_id=? AND grant_id=? AND id=?`).get(account,grant.id,id) as
    {state: Receipt['state']; sent_copy_id: string | null} | undefined;
  if (!row) throw diagnosticError('SEND_REVIEW_CONFLICT');
  return row;
}

export function recordSentCopy(account: number, id: string, providerId: string) {
  requireAccount(account);
  const grant = requireAccess('send');
  getDatabase().prepare(`UPDATE send_outbox SET state='sent_copy',sent_copy_id=?
    WHERE account_id=? AND grant_id=? AND id=? AND state IN ('unknown','accepted')`).run(providerId,account,grant.id,id);
}

/** Only a current source in the account's known Sent folder can confirm an SMTP copy. */
export function findArchivedSentCopy(account: number, receiptId: string): string | undefined {
  requireAccount(account);
  requireAccess('read','send');
  const ids = getDatabase().prepare(`SELECT DISTINCT e.provider_message_id FROM message_group_evidence g
    JOIN emails e ON e.account_id=g.account_id AND e.id=g.email_id
    JOIN message_sources s ON s.account_id=e.account_id AND s.email_id=e.id AND s.present=1
    JOIN mail_folders f ON f.account_id=s.account_id AND f.folder_id=s.folder_id AND f.role='sent'
    WHERE g.account_id=? AND g.message_id=? AND NOT EXISTS (
      SELECT 1 FROM message_group_dirty d WHERE d.account_id=g.account_id AND d.email_id=g.email_id)
    LIMIT 2`).pluck().all(account,'<' + receiptId + '@intentmail.invalid>') as string[];
  return ids.length === 1 ? ids[0] : undefined;
}
