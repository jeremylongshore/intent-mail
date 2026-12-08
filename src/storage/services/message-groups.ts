import { getDatabase } from '../database.js';
import { BlobError } from '../blob-store.js';
import { readOriginal } from './source-archive.js';
import { guardAccount, guardResource, guardStorageCapability } from '../../security/storage-scope.js';
import { AccessDeniedError } from '../../security/access.js';
import { requireIngestionPolicy } from '../../security/content-policy.js';
import { assertSyncLease, currentSyncSignal } from '../../sync/account-lease.js';
import { GROUPING_VERSION, duplicateKey } from '../../grouping/evidence.js';
import { normalizedEvidence, originalEvidence, type ExtractedEvidence } from '../../grouping/extract.js';
import { groupMessages, GroupingError, MAX_GROUP_NODES, type GroupKind, type GroupNode } from '../../grouping/groups.js';

function readable(accountId: number): void {
  guardStorageCapability('read'); guardAccount(accountId);
  if (!Number.isSafeInteger(accountId) || accountId < 1 || !getDatabase().prepare('SELECT 1 FROM accounts WHERE id=? AND is_active=1').get(accountId)) throw new AccessDeniedError();
}
function writable(accountId: number): void {
  readable(accountId); guardStorageCapability('sync'); requireIngestionPolicy(accountId); assertSyncLease(accountId); currentSyncSignal()?.throwIfAborted();
}
interface PendingRow {
  id: number; account_id: number; group_revision: number; thread_id: string | null;
  raw_headers: string | null; reference_headers: string | null; in_reply_to: string | null;
}
interface EvidenceRow {
  account_id: number; email_id: number; version: number; revision: number; message_id: string | null;
  signature: string | null; duplicate_key: string | null; original_hash: string | null; provider_thread_id: string | null; data_json: string;
}

/** Called within the existing account sync lease, or a dedicated CLI rebuild lease. */
export async function rebuildMessageEvidence(accountId: number, limit = 100, refreshEmailId?: number): Promise<{ processed: number; remaining: number }> {
  writable(accountId);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new GroupingError('GROUP_INVALID');
  const db = getDatabase();
  if (db.inTransaction) throw new Error('Grouping parse must run outside a database transaction');
  // Version upgrades and interrupted batches resume without provider re-fetches.
  db.transaction(() => {
    writable(accountId);
    if (refreshEmailId !== undefined) {
      if (anchorAccount(refreshEmailId) !== accountId) throw new AccessDeniedError();
      db.prepare('UPDATE emails SET group_revision=group_revision+1 WHERE account_id=? AND id=?').run(accountId, refreshEmailId);
    }
    db.prepare(`INSERT OR IGNORE INTO message_group_dirty SELECT e.account_id,e.id FROM emails e
      LEFT JOIN message_group_evidence g ON g.account_id=e.account_id AND g.email_id=e.id
      WHERE e.account_id=? AND (g.version IS NULL OR g.version<>? OR g.revision<>e.group_revision)`)
      .run(accountId, GROUPING_VERSION);
    writable(accountId);
  }).immediate();
  const pending = db.prepare(`SELECT e.id,e.account_id,e.group_revision,e.thread_id,
    substr(e.raw_headers,1,65537) raw_headers,substr(e.reference_headers,1,65537) reference_headers,substr(e.in_reply_to,1,65537) in_reply_to
    FROM message_group_dirty d JOIN emails e ON e.id=d.email_id AND e.account_id=d.account_id
    WHERE d.account_id=? ORDER BY d.email_id LIMIT ?`).all(accountId, limit) as PendingRow[];
  let processed = 0;
  for (const row of pending) {
    writable(accountId);
    let evidence: ExtractedEvidence = normalizedEvidence(row.raw_headers, row.reference_headers, row.in_reply_to);
    const source = db.prepare(`SELECT s.id,s.provenance,EXISTS(SELECT 1 FROM archive_parts p WHERE p.source_id=s.id AND p.unavailable_reason IS NOT NULL) unavailable
      FROM emails e JOIN archive_sources s ON s.id=e.current_source_id AND s.account_id=e.account_id AND s.email_id=e.id
      WHERE e.account_id=? AND e.id=? AND s.parse_status='parsed'`)
      .get(accountId, row.id) as { id: number; provenance: string; unavailable: number } | undefined;
    if (source) {
      let bytes: Buffer | undefined;
      try { bytes = readOriginal(accountId, source.id); }
      catch (error) { if (!(error instanceof BlobError)) throw error; evidence.warnings.push('SOURCE_UNAVAILABLE'); }
      if (bytes) {
        try { evidence = await originalEvidence(bytes, { reconstructed: source.provenance === 'reconstructed', unavailableParts: !!source.unavailable }); }
        catch { evidence.warnings.push('SOURCE_PARSE_FAILED'); }
      }
    }
    writable(accountId);
    const committed = db.transaction(() => {
      writable(accountId);
      const current = db.prepare('SELECT group_revision FROM emails WHERE account_id=? AND id=?').get(accountId, row.id) as { group_revision: number } | undefined;
      if (!current || current.group_revision !== row.group_revision) return false;
      db.prepare(`INSERT INTO message_group_evidence(account_id,email_id,version,revision,message_id,signature,duplicate_key,original_hash,provider_thread_id,data_json)
        VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account_id,email_id) DO UPDATE SET
        version=excluded.version,revision=excluded.revision,message_id=excluded.message_id,signature=excluded.signature,
        duplicate_key=excluded.duplicate_key,original_hash=excluded.original_hash,provider_thread_id=excluded.provider_thread_id,data_json=excluded.data_json`)
        .run(accountId, row.id, GROUPING_VERSION, row.group_revision, evidence.messageId, evidence.signature,
          duplicateKey(evidence.messageId, evidence.signature), evidence.originalHash, row.thread_id, JSON.stringify(evidence));
      db.prepare('DELETE FROM message_group_references WHERE account_id=? AND email_id=?').run(accountId, row.id);
      for (const token of evidence.references) db.prepare('INSERT INTO message_group_references VALUES(?,?,?)').run(accountId, row.id, token);
      db.prepare('DELETE FROM message_group_dirty WHERE account_id=? AND email_id=?').run(accountId, row.id);
      writable(accountId);
      if ((db.prepare('SELECT group_revision FROM emails WHERE account_id=? AND id=?').get(accountId, row.id) as { group_revision: number } | undefined)?.group_revision !== row.group_revision) {
        throw new GroupingError('GROUP_REVISION_CONFLICT');
      }
      return true;
    }).immediate();
    if (committed) processed++;
  }
  writable(accountId);
  const remaining = (db.prepare('SELECT COUNT(*) count FROM message_group_dirty WHERE account_id=?').get(accountId) as { count: number }).count;
  return { processed, remaining };
}

function anchorAccount(emailId: number): number {
  guardStorageCapability('read'); guardResource('email', emailId);
  if (!Number.isSafeInteger(emailId) || emailId < 1) throw new AccessDeniedError();
  const row = getDatabase().prepare('SELECT account_id FROM emails WHERE id=?').get(emailId) as { account_id: number } | undefined;
  if (!row) throw new AccessDeniedError(); readable(row.account_id); return row.account_id;
}
function override(accountId: number, emailId: number) {
  const row = getDatabase().prepare('SELECT duplicates_enabled,threads_enabled,revision FROM message_group_overrides WHERE account_id=? AND email_id=?')
    .get(accountId, emailId) as { duplicates_enabled: number; threads_enabled: number; revision: number } | undefined;
  return { duplicatesEnabled: row ? !!row.duplicates_enabled : true, threadsEnabled: row ? !!row.threads_enabled : true, overrideRevision: row?.revision ?? 0 };
}

/** Explicit local display override, optimistic concurrency; no provider or source mutation. */
export function setMessageGrouping(emailId: number, options: { expectedRevision: number; duplicatesEnabled: boolean; threadsEnabled: boolean }) {
  const accountId = anchorAccount(emailId); guardStorageCapability('write');
  if (!Number.isSafeInteger(options.expectedRevision) || options.expectedRevision < 0 || options.expectedRevision >= Number.MAX_SAFE_INTEGER ||
      typeof options.duplicatesEnabled !== 'boolean' || typeof options.threadsEnabled !== 'boolean') throw new GroupingError('GROUP_INVALID');
  return getDatabase().transaction(() => {
    readable(accountId); guardStorageCapability('write');
    if (override(accountId, emailId).overrideRevision !== options.expectedRevision) throw new GroupingError('GROUP_REVISION_CONFLICT');
    getDatabase().prepare(`INSERT INTO message_group_overrides(account_id,email_id,duplicates_enabled,threads_enabled,revision,updated_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(account_id,email_id) DO UPDATE SET duplicates_enabled=excluded.duplicates_enabled,
      threads_enabled=excluded.threads_enabled,revision=excluded.revision,updated_at=excluded.updated_at`)
      .run(accountId, emailId, Number(options.duplicatesEnabled), Number(options.threadsEnabled), options.expectedRevision + 1, Date.now());
    readable(accountId); guardStorageCapability('write'); return { emailId, accountId, ...override(accountId, emailId) };
  }).immediate();
}

/** Authorization and graph completeness precede every count, snippet and representative. */
export function getMessageGroup(emailId: number, kind: GroupKind, requestedAccounts?: number[]) {
  const accountId = anchorAccount(emailId);
  const accounts = [...new Set(requestedAccounts ?? [accountId])];
  if (!accounts.length || accounts.length > 50 || !accounts.includes(accountId)) throw new AccessDeniedError();
  accounts.forEach(readable);
  const db = getDatabase(); const scope = accounts.map(() => '?').join(',');
  return db.transaction(() => {
    accounts.forEach(readable);
    // Never silently under-count while older messages still await evidence extraction.
    if (db.prepare(`SELECT 1 FROM message_group_dirty WHERE account_id IN (${scope}) LIMIT 1`).get(...accounts) ||
        db.prepare(`SELECT 1 FROM emails e LEFT JOIN message_group_evidence g ON g.account_id=e.account_id AND g.email_id=e.id
          WHERE e.account_id IN (${scope}) AND (g.version IS NULL OR g.version<>? OR g.revision<>e.group_revision) LIMIT 1`).get(...accounts, GROUPING_VERSION)) {
      throw new GroupingError('GROUP_INDEX_INCOMPLETE');
    }
    const rows = new Map<number, EvidenceRow>(); const queried = new Set<string>();
    const add = (found: EvidenceRow[]) => {
      for (const row of found) rows.set(row.email_id, row);
      if (rows.size > MAX_GROUP_NODES) throw new GroupingError('GROUP_LIMIT');
    };
    const first = db.prepare('SELECT * FROM message_group_evidence WHERE account_id=? AND email_id=?').get(accountId, emailId) as EvidenceRow;
    add([first]);
    const lookup = (column: 'original_hash' | 'duplicate_key' | 'message_id' | 'provider_thread_id' | 'reference', token: string | null, account?: number) => {
      if (token === null) return;
      const key = JSON.stringify([column, token, account]); if (queried.has(key)) return; queried.add(key);
      if (queried.size > 20000) throw new GroupingError('GROUP_LIMIT');
      const selected = account === undefined ? accounts : [account]; const placeholders = selected.map(() => '?').join(',');
      add((column === 'reference'
        ? db.prepare(`SELECT g.* FROM message_group_references r JOIN message_group_evidence g ON g.account_id=r.account_id AND g.email_id=r.email_id
            WHERE r.account_id IN (${placeholders}) AND r.token=? LIMIT ?`)
        : db.prepare(`SELECT * FROM message_group_evidence WHERE account_id IN (${placeholders}) AND ${column}=? LIMIT ?`))
        .all(...selected, token, MAX_GROUP_NODES + 1) as EvidenceRow[]);
    };
    // Map iteration includes newly inserted candidates. Indexed closure includes collisions
    // even when they do not end up in the group, so ambiguity cannot be page-dependent.
    for (const row of rows.values()) {
      lookup('original_hash', row.original_hash); lookup('duplicate_key', row.duplicate_key);
      lookup('message_id', row.message_id);
      if (kind === 'thread') {
        lookup('provider_thread_id', row.provider_thread_id, row.account_id); lookup('reference', row.message_id);
        const data = JSON.parse(row.data_json) as ExtractedEvidence;
        for (const ref of data.references) { lookup('message_id', ref); lookup('reference', ref); }
      }
    }
    const nodes: GroupNode[] = [...rows.values()].map(row => ({ ...JSON.parse(row.data_json) as ExtractedEvidence,
      id: row.email_id, accountId: row.account_id, providerThreadId: row.provider_thread_id, ...override(row.account_id, row.email_id) }));
    const result = groupMessages(nodes, accounts, emailId, kind);
    const members = result.memberIds.map(id => {
      const row = rows.get(id)!;
      const summary = db.prepare(`SELECT id,account_id accountId,provider_message_id providerMessageId,current_source_id currentSourceId,
        substr(subject,1,1000) subject,substr(from_address,1,500) sender,substr(snippet,1,500) snippet,date,
        (SELECT COUNT(*) FROM archive_sources s WHERE s.account_id=e.account_id AND s.email_id=e.id) originalCount
        FROM emails e WHERE account_id=? AND id=?`).get(row.account_id, id);
      const graphRecovery = db.prepare(`SELECT canonical_email_id canonicalEmailId,source_id sourceId,immutable_id immutableId,
        plan_hash planHash,resolved_at resolvedAt FROM graph_historical_copies WHERE account_id=? AND email_id=?`).get(row.account_id, id) ?? null;
      return { ...summary as object, ...override(row.account_id, id), graphRecovery };
    });
    accounts.forEach(readable);
    return { ...result, accountIds: accounts.sort((a, b) => a - b), members, evidenceVersion: GROUPING_VERSION };
  })();
}
