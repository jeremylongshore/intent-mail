import type { FixtureChange, FixtureMessage } from './corpus.js';
import type { QueryJudgment } from './queries-v1.js';

export interface SnapshotRow {
  id: string; accountId: number; providerId: string; folderIds: string[]; flags: string[]; mimeSha256: string;
}
interface Truth extends SnapshotRow { topic: string; project: string; hasAttachments: boolean; tags: string[] }
export interface Scope { accountIds?: readonly number[]; folderIds?: readonly string[] }
const sorted = (values: string[]) => [...values].sort();
function inScope(row: SnapshotRow, scope: Scope): boolean {
  return (!scope.accountIds || scope.accountIds.includes(row.accountId)) &&
    (!scope.folderIds || row.folderIds.some(folder => scope.folderIds!.includes(folder)));
}

/** Independent in-memory remote truth. It never imports storage, provider adapters or search code. */
export class CorpusOracle {
  private readonly rows = new Map<string, Truth>();
  private nextSequence = 0;
  private readonly crashed = new Set<number>();
  constructor(messages: Iterable<FixtureMessage>) {
    for (const message of messages) this.add(message);
  }
  private add(message: FixtureMessage): void {
    if (this.rows.has(message.id)) throw new Error(`Duplicate fixture identity: ${message.id}`);
    this.rows.set(message.id, { id: message.id, accountId: message.accountId, providerId: message.providerId,
      folderIds: [...message.folderIds], flags: [...message.flags], mimeSha256: message.mimeSha256,
      topic: message.topic, project: message.project, hasAttachments: message.hasAttachments, tags: [...message.tags] });
  }
  apply(change: FixtureChange): void {
    if (change.sequence !== this.nextSequence) throw new Error('History is missing, duplicated or out of order');
    switch (change.kind) {
      case 'append': this.add(change.message); break;
      case 'crash':
        if (this.crashed.has(change.accountId)) throw new Error('Duplicate crash without restart');
        this.crashed.add(change.accountId); break;
      case 'restart':
        if (!this.crashed.delete(change.accountId)) throw new Error('Restart without crash');
        break;
      case 'checkpoint': break;
      default: {
        const row = this.rows.get(change.id);
        if (!row || row.accountId !== change.accountId) throw new Error('Change targets a missing message or wrong account');
        if (change.kind === 'delete') this.rows.delete(change.id);
        else if (change.kind === 'flags') row.flags = [...change.flags];
        else {
          if (!row.folderIds.includes(change.from)) throw new Error('Move has the wrong source folder');
          row.folderIds = [...new Set([...row.folderIds.filter(f => f !== change.from), change.to])];
          if (change.newProviderId) row.providerId = change.newProviderId;
        }
      }
    }
    this.nextSequence++;
  }
  get size(): number { return this.rows.size; }
  get appliedChanges(): number { return this.nextSequence; }
  *snapshot(scope: Scope = {}): Generator<SnapshotRow> {
    for (const row of this.rows.values()) if (inScope(row, scope)) {
      yield { id: row.id, accountId: row.accountId, providerId: row.providerId,
        folderIds: sorted(row.folderIds), flags: sorted(row.flags), mimeSha256: row.mimeSha256 };
    }
  }
  /** Detect omission, duplication, scope leakage and data/provenance corruption independently. */
  verify(actual: Iterable<SnapshotRow>, scope: Scope = {}): void {
    const seen = new Set<string>();
    for (const row of actual) {
      if (seen.has(row.id)) throw new Error(`DUPLICATE_MESSAGE: ${row.id}`);
      seen.add(row.id);
      if (!inScope(row, scope)) throw new Error(`SCOPE_LEAK: ${row.id}`);
      const expected = this.rows.get(row.id);
      if (!expected || !inScope(expected, scope)) throw new Error(`UNEXPECTED_MESSAGE: ${row.id}`);
      if (row.accountId !== expected.accountId || row.providerId !== expected.providerId || row.mimeSha256 !== expected.mimeSha256 ||
          JSON.stringify(sorted(row.folderIds)) !== JSON.stringify(sorted(expected.folderIds)) ||
          JSON.stringify(sorted(row.flags)) !== JSON.stringify(sorted(expected.flags))) throw new Error(`STATE_MISMATCH: ${row.id}`);
    }
    for (const row of this.rows.values()) if (inScope(row, scope) && !seen.has(row.id)) throw new Error(`MISSING_MESSAGE: ${row.id}`);
  }
  relevantIds(query: QueryJudgment): string[] {
    const result: string[] = [];
    for (const row of this.rows.values()) {
      if (query.accountId !== undefined && row.accountId !== query.accountId) continue;
      if (query.folderId !== undefined && !row.folderIds.includes(query.folderId)) continue;
      if (query.topic !== undefined && row.topic !== query.topic) continue;
      if (query.project !== undefined && row.project !== query.project) continue;
      if (query.hasAttachments !== undefined && row.hasAttachments !== query.hasAttachments) continue;
      if (query.tag !== undefined && !row.tags.includes(query.tag)) continue;
      result.push(row.id);
    }
    return result.sort();
  }
}
