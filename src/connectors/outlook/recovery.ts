import { createHash } from 'node:crypto';
import { z } from 'zod';
import { getDatabase } from '../../storage/database.js';
import { readGraphJob, commitGraphJob } from '../../storage/services/graph-state.js';
import { guardAccount, guardResource, guardStorageCapability } from '../../security/storage-scope.js';
import { requireIngestionPolicy } from '../../security/content-policy.js';
import { diagnosticError } from '../../security/diagnostics.js';
import { assertSyncLease, runAccountProviderMaintenance } from '../../sync/account-lease.js';
import type { OutlookClient } from './client.js';

const selection = z.object({ emailIds: z.array(z.number().int().positive()).min(2).max(100), canonicalEmailId: z.number().int().positive() });
export type GraphRecoverySelection = z.infer<typeof selection>;
interface Row { id: number; provider_message_id: string; group_revision: number; current_source_id: number | null }
interface Attachment { id: number; email_id: number; provider_attachment_id: string | null; local_path: string | null }
const invalid = () => diagnosticError('GRAPH_RECOVERY_INVALID');
const stale = () => diagnosticError('GRAPH_RECOVERY_STALE');
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function authorize(accountId: number, input: GraphRecoverySelection): void {
  selection.parse(input); guardAccount(accountId); guardStorageCapability('read'); guardStorageCapability('sync');
  if (new Set(input.emailIds).size !== input.emailIds.length || !input.emailIds.includes(input.canonicalEmailId)) throw invalid();
  for (const emailId of input.emailIds) guardResource('email', emailId);
  const db = getDatabase();
  for (const emailId of input.emailIds) {
    if (!db.prepare('SELECT 1 FROM emails WHERE account_id=? AND id=?').get(accountId, emailId)) throw invalid();
  }
  requireIngestionPolicy(accountId);
}
function snapshot(accountId: number, input: GraphRecoverySelection) {
  authorize(accountId, input); assertSyncLease(accountId);
  const db = getDatabase(); const job = readGraphJob(accountId);
  const account = db.prepare('SELECT backend,is_active FROM accounts WHERE id=?').get(accountId) as { backend: string; is_active: number };
  if (!account.is_active || account.backend !== 'microsoft-graph' || job?.state.phase !== 'migrate') throw invalid();
  const ids = [...input.emailIds].sort((a, b) => a - b); const placeholders = ids.map(() => '?').join(',');
  const rows = db.prepare(`SELECT id,provider_message_id,group_revision,current_source_id FROM emails WHERE account_id=? AND id IN (${placeholders}) ORDER BY id`).all(accountId, ...ids) as Row[];
  if (rows.some(row => row.id > job.state.migrationUntil)) throw invalid();
  // No chains: only the selected canonical row may already retain older copies.
  if (db.prepare(`SELECT 1 FROM graph_historical_copies WHERE account_id=? AND
    (email_id IN (${placeholders}) OR (canonical_email_id IN (${placeholders}) AND canonical_email_id<>?))`)
    .get(accountId, ...ids, ...ids, input.canonicalEmailId)) throw invalid();
  const attachments = db.prepare(`SELECT * FROM attachments WHERE email_id IN (${placeholders}) ORDER BY id LIMIT 1001`).all(...ids) as Attachment[];
  if (attachments.length > 1000) throw invalid();
  const sources = db.prepare(`SELECT * FROM message_sources WHERE account_id=? AND email_id IN (${placeholders}) ORDER BY email_id,folder_id,epoch,remote_id LIMIT 1001`).all(accountId, ...ids);
  if (sources.length > 1000) throw invalid();
  const aliases = db.prepare(`SELECT resource_type,source_id,immutable_id,email_id FROM graph_id_aliases WHERE account_id=? AND email_id IN (${placeholders}) ORDER BY resource_type,source_id LIMIT 10001`).all(accountId, ...ids) as Array<{ resource_type: string; source_id: string; immutable_id: string; email_id: number }>;
  if (aliases.length > 10000) throw invalid();
  return { accountId, canonicalEmailId: input.canonicalEmailId, job, rows, attachments, sources, aliases };
}
type Snapshot = ReturnType<typeof snapshot>;
function converted(snap: Snapshot, row: Row): boolean {
  return snap.aliases.some(a => a.resource_type === 'message' && a.email_id === row.id && a.immutable_id === row.provider_message_id);
}
async function prepare(accountId: number, input: GraphRecoverySelection, client: OutlookClient) {
  const db = getDatabase(); const before = db.transaction(() => snapshot(accountId, input))();
  const items = before.rows.flatMap(row => converted(before, row) ? [] : [
    { type: 'message' as const, source: row.provider_message_id, emailId: row.id, localId: row.id },
    ...before.attachments.filter(a => a.email_id === row.id && a.provider_attachment_id).map(a =>
      ({ type: 'attachment' as const, source: a.provider_attachment_id!, emailId: row.id, localId: a.id })),
  ]);
  const ids = [...new Set(items.map(i => i.source))].sort(); const translated = new Map<string, string>();
  client.bindArchiveAccount(accountId);
  for (let offset = 0; offset < ids.length; offset += 1000) {
    authorize(accountId, input); assertSyncLease(accountId);
    const batch = ids.slice(offset, offset + 1000); const result = await client.translateIds(batch);
    authorize(accountId, input); assertSyncLease(accountId);
    for (const value of result) {
      if (!batch.includes(value.sourceId) || !value.targetId || value.targetId.length > 2048 || translated.has(value.sourceId)) throw invalid();
      translated.set(value.sourceId, value.targetId);
    }
    if (batch.some(id => !translated.has(id))) throw invalid();
  }
  if (hash(before) !== hash(db.transaction(() => snapshot(accountId, input))())) throw stale();
  const targets = before.rows.map(row => converted(before, row) ? row.provider_message_id : translated.get(row.provider_message_id)!);
  if (new Set(targets).size !== 1) throw invalid();
  const immutableId = targets[0];
  const existing = db.prepare('SELECT id FROM emails WHERE account_id=? AND provider_message_id=?').get(accountId, immutableId) as { id: number } | undefined;
  if (existing && existing.id !== input.canonicalEmailId) throw invalid();
  if (before.rows.some(row => row.id !== input.canonicalEmailId && converted(before, row))) throw invalid();
  const mappings = items.map(i => ({ ...i, target: translated.get(i.source)! }));
  const planHash = hash({ before, mappings, immutableId });
  return { before, mappings, immutableId, planHash };
}

/** Explicit preview/apply. Only Graph ID translation runs remotely; no mailbox writes. */
export async function recoverGraphCollision(accountId: number, input: GraphRecoverySelection,
  source: () => Promise<OutlookClient>, expectedPlanHash?: string) {
  authorize(accountId, input); // Before lease admission or loading credentials.
  if (expectedPlanHash !== undefined && !/^[0-9a-f]{64}$/.test(expectedPlanHash)) throw invalid();
  return runAccountProviderMaintenance(accountId, async () => {
    snapshot(accountId, input); // Reject invalid state before credential refresh or provider I/O.
    const client = await source(); authorize(accountId, input); assertSyncLease(accountId);
    const plan = await prepare(accountId, input, client);
    if (expectedPlanHash !== undefined) {
      if (plan.planHash !== expectedPlanHash) throw stale();
      const db = getDatabase();
      commitGraphJob(accountId, plan.before.job.revision, plan.before.job.state, () => {
        // writeGraphJob has advanced the revision inside this transaction only.
        const current = snapshot(accountId, input); current.job.revision--;
        if (hash(current) !== hash(plan.before)) throw stale();
        db.prepare('INSERT INTO graph_recovery_events(account_id,plan_hash,evidence_json,resolved_at) VALUES(?,?,?,?)')
          .run(accountId, plan.planHash, JSON.stringify({ before: plan.before, mappings: plan.mappings, immutableId: plan.immutableId }), new Date().toISOString());
        for (const row of plan.before.rows) {
          if (row.id === input.canonicalEmailId) continue;
          db.prepare(`INSERT INTO graph_historical_copies(account_id,email_id,canonical_email_id,source_id,immutable_id,plan_hash,evidence_json,resolved_at)
            VALUES(?,?,?,?,?,?,?,?)`).run(accountId, row.id, input.canonicalEmailId, row.provider_message_id, plan.immutableId, plan.planHash,
            JSON.stringify({ version: 1, jobRevision: plan.before.job.revision, row,
              mappings: plan.mappings.filter(m => m.emailId === row.id),
              attachments: plan.before.attachments.filter(a => a.email_id === row.id),
              sources: plan.before.sources.filter(s => (s as { email_id: number }).email_id === row.id) }), new Date().toISOString());
          db.prepare('UPDATE message_sources SET present=0 WHERE account_id=? AND email_id=?').run(accountId, row.id);
        }
        for (const item of plan.mappings) {
          db.prepare(`INSERT INTO graph_recovery_aliases(account_id,email_id,resource_type,source_id,immutable_id,local_id,plan_hash)
            VALUES(?,?,?,?,?,?,?)`).run(accountId, item.emailId, item.type, item.source, item.target, item.localId, plan.planHash);
          // Aliases from previous migration pages are immutable provenance.
          const old = db.prepare('SELECT immutable_id,email_id FROM graph_id_aliases WHERE account_id=? AND resource_type=? AND source_id=?')
            .get(accountId, item.type, item.source) as { immutable_id: string; email_id: number } | undefined;
          if (old && old.immutable_id !== item.target) throw stale();
          if (!old) db.prepare('INSERT INTO graph_id_aliases(account_id,resource_type,source_id,immutable_id,email_id) VALUES(?,?,?,?,?)')
            .run(accountId, item.type, item.source, item.target, item.emailId);
          if (item.emailId !== input.canonicalEmailId) continue;
          if (item.type === 'message') {
            db.prepare('UPDATE emails SET provider_message_id=? WHERE account_id=? AND id=?').run(item.target, accountId, item.emailId);
            db.prepare("UPDATE message_sources SET remote_id=?,epoch='immutable' WHERE account_id=? AND email_id=?").run(item.target, accountId, item.emailId);
          } else db.prepare('UPDATE attachments SET provider_attachment_id=? WHERE email_id=? AND id=?').run(item.target, item.emailId, item.localId);
        }
        authorize(accountId, input); assertSyncLease(accountId);
      });
    }
    return { applied: expectedPlanHash !== undefined, planHash: plan.planHash, jobRevision: plan.before.job.revision,
      accountId, canonicalEmailId: input.canonicalEmailId, immutableId: plan.immutableId,
      historicalEmailIds: plan.before.rows.filter(r => r.id !== input.canonicalEmailId).map(r => r.id),
      copies: plan.before.rows.map(r => ({ emailId: r.id, providerMessageId: r.provider_message_id, currentSourceId: r.current_source_id,
        attachmentCount: plan.before.attachments.filter(a => a.email_id === r.id).length })) };
  });
}

/** Read retained source identities without exposing local cache paths or unselected accounts. */
export function readGraphRecovery(accountId: number, planHash: string) {
  guardAccount(accountId); guardStorageCapability('read');
  if (!/^[0-9a-f]{64}$/.test(planHash)) throw invalid();
  const row = getDatabase().prepare('SELECT evidence_json,resolved_at,redacted_hash,redacted_by_purge FROM graph_recovery_events WHERE account_id=? AND plan_hash=?')
    .get(accountId, planHash) as { evidence_json: string; resolved_at: string; redacted_hash: string | null; redacted_by_purge: string | null } | undefined;
  if (!row) throw invalid();
  const evidence = JSON.parse(row.evidence_json) as { before: Snapshot; mappings: Array<{ type: string; source: string; emailId: number; localId: number; target: string }>; immutableId: string; purgedEmailIds?: number[] };
  if (row.redacted_hash !== null && (!row.redacted_by_purge || !getDatabase().prepare(
    "SELECT 1 FROM archive_purge_jobs WHERE id=? AND account_id=? AND state IN ('purging','complete')").get(row.redacted_by_purge, accountId))) throw invalid();
  if (hash(evidence) !== (row.redacted_hash ?? planHash) || evidence.before.accountId !== accountId) throw invalid();
  return { accountId, planHash, resolvedAt: row.resolved_at, canonicalEmailId: evidence.before.canonicalEmailId,
    ...(row.redacted_hash === null ? {} : { evidenceState: 'redacted', evidenceHash: row.redacted_hash, redactedByPurge: row.redacted_by_purge, purgedEmailIds: evidence.purgedEmailIds }),
    immutableId: evidence.immutableId, jobRevision: evidence.before.job.revision,
    copies: evidence.before.rows.map(r => ({ emailId: r.id, providerMessageId: r.provider_message_id, currentSourceId: r.current_source_id })),
    sources: evidence.before.sources, aliases: evidence.mappings };
}
