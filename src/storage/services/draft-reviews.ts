/** Persist draft review versions without retaining message content. */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { EmailDraft } from '../../agents/email-connector.js';
import { draftReviewDigest, type DraftReviewSnapshot } from '../../agents/draft-review.js';
import { requireAccess, requireAccount } from '../../security/access.js';
import { getDatabase } from '../database.js';

const DraftId = z.string().min(1).max(512).refine(value => !/[\r\n\0]/.test(value));
const Provider = z.enum(['gmail', 'outlook', 'imap']);
export class DraftReviewConflictError extends Error {
  readonly code = 'DRAFT_REVIEW_CONFLICT';
  constructor() { super('Draft changed after its reviewed version'); }
}
export interface StoredDraftReview extends DraftReviewSnapshot {
  id: string;
  accountId: number;
  provider: z.infer<typeof Provider>;
  providerDraftId: string;
  state: 'current' | 'stale' | 'deleted';
  createdAt: number;
}
interface ReviewRow {
  id: string; account_id: number; provider: StoredDraftReview['provider']; provider_draft_id: string;
  version: number; digest: string; state: StoredDraftReview['state']; created_at: number;
}
function scoped(accountId: number, provider: string, providerDraftId: string) {
  const id = z.number().int().positive().parse(accountId);
  const backend = Provider.parse(provider);
  const draftId = DraftId.parse(providerDraftId);
  requireAccess('draft');
  if (requireAccount(id) !== id) throw new Error('Access denied');
  return { id, backend, draftId };
}
function fromRow(row: ReviewRow): StoredDraftReview {
  return { id: row.id, accountId: row.account_id, provider: row.provider, providerDraftId: row.provider_draft_id,
    version: row.version, digest: row.digest, state: row.state, createdAt: row.created_at };
}

/** Identify the draft state before awaiting a provider snapshot. */
export function draftReviewCheckpoint(accountId: number, provider: string, providerDraftId: string) {
  const { id, backend, draftId } = scoped(accountId, provider, providerDraftId);
  return getDatabase().prepare(`SELECT
    COALESCE((SELECT generation FROM draft_mutation_generations
      WHERE account_id=@id AND provider=@backend AND provider_draft_id=@draftId),0) AS generation,
    (SELECT COALESCE(MAX(version),0) FROM draft_review_versions
      WHERE account_id=@id AND provider=@backend AND provider_draft_id=@draftId) AS version`)
    .get({ id, backend, draftId }) as { generation: number; version: number };
}

function advanceGeneration(accountId: number, provider: string, providerDraftId: string) {
  getDatabase().prepare(`INSERT INTO draft_mutation_generations VALUES(?,?,?,1)
    ON CONFLICT(account_id,provider,provider_draft_id) DO UPDATE SET generation=generation+1`)
    .run(accountId, provider, providerDraftId);
}

/** Create a new immutable review version and make every previous version stale. */
export function recordDraftReview(accountId: number, provider: string, providerDraftId: string, draft: EmailDraft, revision: string, checkpoint: ReturnType<typeof draftReviewCheckpoint>, submissionDigest: string): StoredDraftReview {
  const scope = scoped(accountId, provider, providerDraftId);
  const providerRevision = z.string().min(1).max(2048).parse(revision);
  const digest = draftReviewDigest(draft);
  const now = Date.now();
  const db = getDatabase();
  return db.transaction(() => {
    const current = draftReviewCheckpoint(accountId, provider, providerDraftId);
    if (current.version !== checkpoint.version || current.generation !== checkpoint.generation) throw new DraftReviewConflictError();
    db.prepare(`UPDATE draft_review_versions SET state='stale',invalidated_at=?
      WHERE account_id=? AND provider=? AND provider_draft_id=? AND state='current'`)
      .run(now, scope.id, scope.backend, scope.draftId);
    const row: ReviewRow = { id: randomUUID(), account_id: scope.id, provider: scope.backend,
      provider_draft_id: scope.draftId, version: current.version + 1, digest, state: 'current', created_at: now };
    db.prepare(`INSERT INTO draft_review_versions
      (id,account_id,provider,provider_draft_id,version,digest,state,created_at,invalidated_at,provider_revision,submission_digest)
      VALUES(?,?,?,?,?,?,?,?,NULL,?,?)`)
      .run(row.id,row.account_id,row.provider,row.provider_draft_id,row.version,row.digest,row.state,row.created_at,providerRevision,submissionDigest);
    return fromRow(row);
  }).immediate();
}

/** Invalidate a review before attempting a provider draft update or deletion. */
export function invalidateDraftReview(accountId: number, provider: string, providerDraftId: string, deleted = false): boolean {
  const scope = scoped(accountId, provider, providerDraftId);
  return getDatabase().transaction(() => {
    advanceGeneration(scope.id, scope.backend, scope.draftId);
    const result = getDatabase().prepare(`UPDATE draft_review_versions SET state=?,invalidated_at=?
      WHERE account_id=? AND provider=? AND provider_draft_id=? AND state='current'`)
      .run(deleted ? 'deleted' : 'stale', Date.now(), scope.id, scope.backend, scope.draftId);
    return result.changes > 0;
  }).immediate();
}

/** The connector calls this before a provider update, so a stale review cannot race an edit. */
export function invalidateDraftReviewBeforeUpdate(accountId: number, provider: string, providerDraftId: string, expectedVersion?: number): string | undefined {
  if (expectedVersion !== undefined && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)) throw new DraftReviewConflictError();
  const scope = scoped(accountId, provider, providerDraftId);
  const db = getDatabase(); const now = Date.now();
  return db.transaction(() => {
    const current = db.prepare(`SELECT id,version,provider_revision FROM draft_review_versions WHERE account_id=? AND provider=?
      AND provider_draft_id=? AND state='current'`).get(scope.id,scope.backend,scope.draftId) as { id: string; version: number; provider_revision: string | null } | undefined;
    if (expectedVersion === undefined && current) throw new DraftReviewConflictError();
    if (expectedVersion !== undefined && current?.version !== expectedVersion) throw new DraftReviewConflictError();
    if (!current) return undefined;
    if (!current.provider_revision) throw new DraftReviewConflictError();
    db.prepare("UPDATE draft_review_versions SET state='stale',invalidated_at=? WHERE id=? AND state='current'").run(now,current.id);
    return current.provider_revision;
  }).immediate();
}

/** Mark a provider draft and its latest review as deleted after successful deletion. */
export function markDraftReviewDeleted(accountId: number, provider: string, providerDraftId: string): boolean {
  const scope = scoped(accountId, provider, providerDraftId);
  return getDatabase().transaction(() => {
    advanceGeneration(scope.id, scope.backend, scope.draftId);
    const result = getDatabase().prepare(`UPDATE draft_review_versions SET state='deleted',invalidated_at=COALESCE(invalidated_at,?)
      WHERE id=(SELECT id FROM draft_review_versions WHERE account_id=? AND provider=? AND provider_draft_id=?
        ORDER BY version DESC LIMIT 1) AND state IN ('current','stale')`)
      .run(Date.now(), scope.id, scope.backend, scope.draftId);
    return result.changes > 0;
  }).immediate();
}

export function getCurrentDraftReview(accountId: number, provider: string, providerDraftId: string): StoredDraftReview | null {
  const scope = scoped(accountId, provider, providerDraftId);
  const row = getDatabase().prepare(`SELECT * FROM draft_review_versions WHERE account_id=? AND provider=?
    AND provider_draft_id=? AND state='current'`).get(scope.id,scope.backend,scope.draftId) as ReviewRow | undefined;
  return row ? fromRow(row) : null;
}

/** A review is usable only for its current version and exact content digest. */
export function matchesCurrentDraftReview(accountId: number, provider: string, providerDraftId: string,
  version: number, draft: EmailDraft): boolean {
  const current = getCurrentDraftReview(accountId, provider, providerDraftId);
  return current !== null && current.version === version && current.digest === draftReviewDigest(draft);
}
