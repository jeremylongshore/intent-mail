import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root = mkdtempSync(join(tmpdir(), 'intentmail-query-pages-')); const mask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(root, 'archive.db');
const { initDatabase, getDatabase, closeDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { issueAccessGrant, revokeAccessGrant, withAccessToken } = await import('../security/access.js');
const { searchArchivePage, SNAPSHOT_LIMITS, cleanupSearchSnapshots } = await import('./archive-search.js');
beforeAll(async () => {
  await initDatabase(); runMigrations();
  getDatabase().exec(`INSERT INTO accounts(id,provider,backend,email,last_sync_at) VALUES
    (1,'imap','imap','reader@example.invalid','2026-01-01T00:00:00Z'),(2,'imap','imap','other@example.invalid',NULL);
    INSERT INTO mail_folders(account_id,folder_id,display_name,role) VALUES (1,'INBOX','INBOX','inbox'),(2,'INBOX','INBOX','inbox');`);
});
afterAll(() => { closeDatabase(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });
let sequence = 0;
function fixture(count = 7) {
  const group = `snapshot${++sequence}`; const first = sequence * 100;
  const insert = getDatabase().prepare(`INSERT INTO emails(id,account_id,provider_message_id,from_address,to_addresses,subject,body_text,date,labels)
    VALUES(?,1,?,'sender@example.invalid','[]',?,printf('%0320d',0)||'PRIVATE_BODY_TAIL','2026-01-01T00:00:00Z','["INBOX"]')`);
  for (let i = 1; i <= count; i++) insert.run(first + i, group + i, group);
  const grant = issueAccessGrant({ label: 'snapshot fixture', accountIds: [1] });
  const query = { query: group, limit: 2 };
  return { ...grant, group, first, query, ids: Array.from({ length: count }, (_, i) => first + count - i) };
}
describe('durable grant-bound search snapshots', () => {
  it('preserves membership, order and metadata across inserts, updates, deletes and process reopen', async () => {
    const f = fixture(); const first = await withAccessToken(f.token, () => searchArchivePage(f.query));
    expect(first.emails.map(e => e.id)).toEqual(f.ids.slice(0, 2)); expect(first.total).toBe(7);
    expect(first.emails[0].localRef).toMatch(/^intentmail:\/\/[a-f0-9]{32}\/accounts\/1\/messages\//);
    expect(first.freshness).toEqual({ lastSyncAt: '2026-01-01T00:00:00Z', observedFolders: 0, selectedFolders: 1 });
    expect(JSON.stringify(first)).not.toContain('PRIVATE_BODY_TAIL');
    getDatabase().prepare('UPDATE emails SET subject=?,date=? WHERE id=?').run('changed', '2027-01-01', f.first + 5);
    getDatabase().prepare('DELETE FROM emails WHERE id=?').run(f.first + 4);
    getDatabase().prepare("INSERT INTO emails(account_id,provider_message_id,from_address,to_addresses,subject,date) VALUES(1,?,'new@example.invalid','[]',?,'2028-01-01')").run(f.group + 'new', f.group);
    closeDatabase(); await initDatabase(); runMigrations();
    const collected = [...first.emails]; let next = first.nextCursor;
    while (next) {
      const current = next;
      const page = await withAccessToken(f.token, () => searchArchivePage({ cursor: current }));
      const retry = await withAccessToken(f.token, () => searchArchivePage({ cursor: current }));
      expect(retry).toEqual(page); expect(page.total).toBe(7);
      collected.push(...page.emails); next = page.nextCursor;
    }
    expect(collected.map(e => e.id)).toEqual(f.ids); expect(new Set(collected.map(e => e.id)).size).toBe(7);
    expect(collected.find(e => e.id === f.first + 5)?.subject).toBe(f.group);
    const removed = collected.find(e => e.id === f.first + 4)!;
    expect(removed.available).toBe(false); expect(removed).not.toHaveProperty('subject');
    const cached = getDatabase().prepare('SELECT payload FROM search_snapshot_items WHERE email_id=?').all(f.first + 4);
    expect(cached).toEqual([{ payload: null }]);
    const newQuery = await withAccessToken(f.token, () => searchArchivePage({ query: f.group, limit: 100 }));
    expect(newQuery.total).toBe(6); expect(newQuery.snapshotId).not.toBe(first.snapshotId);
    expect(newQuery.emails.map(e => e.id)).not.toContain(f.first + 5);
  });
  it('rejects changed filters, sizes, forged offsets, another grant and another account before disclosure', async () => {
    const f = fixture(); const page = await withAccessToken(f.token, () => searchArchivePage(f.query));
    const another = issueAccessGrant({ label: 'other reader', accountIds: [1,2] });
    for (const args of [{ cursor: page.nextCursor, query: f.group }, { cursor: page.nextCursor, limit: 3 },
      { cursor: page.nextCursor!.replace('_2_', '_4_') }, { cursor: 'imq1_invalid' }]) {
      await expect(withAccessToken(f.token, () => searchArchivePage(args))).rejects.toMatchObject({ code: 'INVALID_CURSOR' });
    }
    for (const accountId of [1,2]) await expect(withAccessToken(another.token, () => searchArchivePage({ cursor: page.nextCursor, accountId }))).rejects.toMatchObject({ code: 'INVALID_CURSOR' });
    expect(() => searchArchivePage(f.query)).toThrow('Access denied');
    revokeAccessGrant(f.grant.id);
    await expect(withAccessToken(f.token, () => searchArchivePage({ cursor: page.nextCursor }))).rejects.toThrow('Access denied');
    cleanupSearchSnapshots(); expect(getDatabase().prepare('SELECT id FROM search_snapshots WHERE id=?').get(page.snapshotId)).toBeUndefined();
  });
  it('rejects expired pages, disabled accounts and schema-invalid limits and redacts transferred ownership', async () => {
    const f = fixture(); const page = await withAccessToken(f.token, () => searchArchivePage(f.query));
    getDatabase().prepare('UPDATE emails SET account_id=2 WHERE id=?').run(f.first + 5);
    const next = await withAccessToken(f.token, () => searchArchivePage({ cursor: page.nextCursor }));
    expect(next.emails[0]).toMatchObject({ id: f.first + 5, available: false });
    getDatabase().exec('UPDATE accounts SET is_active=0 WHERE id=1');
    await expect(withAccessToken(f.token, () => searchArchivePage({ cursor: page.nextCursor }))).rejects.toThrow('Access denied');
    getDatabase().exec('UPDATE accounts SET is_active=1 WHERE id=1');
    getDatabase().prepare('UPDATE search_snapshots SET expires_at=0 WHERE id=?').run(page.snapshotId);
    await expect(withAccessToken(f.token, () => searchArchivePage({ cursor: page.nextCursor }))).rejects.toMatchObject({ code: 'INVALID_CURSOR' });
    for (const limit of [0, 101, 1.5]) await expect(withAccessToken(f.token, () => searchArchivePage({ limit }))).rejects.toThrow();
  });
  it('serves a complete page while a separate sync connection owns the SQLite writer', async () => {
    const f = fixture(2);
    const writer = new Database(process.env.INTENTMAIL_DB_PATH!);
    writer.exec('BEGIN IMMEDIATE');
    try {
      const page = await withAccessToken(f.token, () => searchArchivePage({ ...f.query, offset: 1 }));
      expect(page.emails.map(row => row.id)).toEqual(f.ids.slice(1));
      expect(page.total).toBe(2);
      expect(page.nextCursor).toBeUndefined();
    } finally { writer.exec('ROLLBACK'); writer.close(); }
  });
  it('replaces the oldest snapshot at the per-grant limit and does not retain one-page searches', async () => {
    const f = fixture();
    const before = (getDatabase().prepare('SELECT COUNT(*) AS n FROM search_snapshots').get() as { n: number }).n;
    for (let i=0; i<8; i++) await withAccessToken(f.token, () => searchArchivePage({ query: f.group, limit: 100 }));
    expect((getDatabase().prepare('SELECT COUNT(*) AS n FROM search_snapshots').get() as { n: number }).n).toBe(before);
    const cursors: string[] = [];
    for (let i=0; i<SNAPSHOT_LIMITS.perGrant; i++) cursors.push((await withAccessToken(f.token, () => searchArchivePage(f.query))).nextCursor!);
    const other = fixture(); const kept = (await withAccessToken(other.token, () => searchArchivePage(other.query))).nextCursor!;
    // One-page searches still work at the limit and evict nothing.
    await withAccessToken(f.token, () => searchArchivePage({ query: f.group, limit: 100 }));
    expect((await withAccessToken(f.token, () => searchArchivePage({ cursor: cursors[0] }))).emails.map(e => e.id)).toEqual(f.ids.slice(2,4));
    const newest = (await withAccessToken(f.token, () => searchArchivePage(f.query))).nextCursor!;
    await expect(withAccessToken(f.token, () => searchArchivePage({ cursor: cursors[0] }))).rejects.toMatchObject({ code: 'INVALID_CURSOR' });
    for (const cursor of [...cursors.slice(1), newest]) {
      expect((await withAccessToken(f.token, () => searchArchivePage({ cursor }))).emails.map(e => e.id)).toEqual(f.ids.slice(2,4));
    }
    expect((getDatabase().prepare('SELECT COUNT(*) AS n FROM search_snapshots WHERE grant_id=?').get(f.grant.id) as { n: number }).n).toBe(SNAPSHOT_LIMITS.perGrant);
    // Eviction never reaches another grant's continuation.
    expect((await withAccessToken(other.token, () => searchArchivePage({ cursor: kept }))).emails).toHaveLength(2);
    revokeAccessGrant(other.grant.id); revokeAccessGrant(f.grant.id); cleanupSearchSnapshots();
  });
  it('rejects excessive source membership without silently truncating provenance', async () => {
    const f = fixture(1); const db = getDatabase();
    const insert = db.prepare("INSERT INTO message_sources(account_id,folder_id,epoch,remote_id,email_id,present) VALUES(1,'INBOX','1',?,?,1)");
    db.transaction(() => { for (let i=0; i<=SNAPSHOT_LIMITS.sourcesPerMessage; i++) insert.run(String(i), f.first+1); })();
    await expect(withAccessToken(f.token, () => searchArchivePage(f.query))).rejects.toMatchObject({ code: 'SEARCH_BUDGET_EXCEEDED' });
    expect(db.prepare('SELECT id FROM search_snapshots WHERE grant_id=?').all(f.grant.id)).toEqual([]);
    db.prepare('DELETE FROM message_sources WHERE email_id=?').run(f.first+1);
  });
  it('fails atomically on a 100001-message query and still permits a narrower search', async () => {
    const db = getDatabase(); const grant = issueAccessGrant({ label: 'row budget fixture', accountIds: [1] });
    db.prepare(`WITH RECURSIVE series(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM series WHERE n < ?)
      INSERT INTO emails(account_id,provider_message_id,from_address,to_addresses,subject,date)
      SELECT 1,'budget-'||n,'budget@example.invalid','[]','budget fixture','2026-01-01' FROM series`).run(SNAPSHOT_LIMITS.rows+1);
    await expect(withAccessToken(grant.token, () => searchArchivePage({ from: 'budget@example.invalid' })))
      .rejects.toMatchObject({ code: 'SEARCH_BUDGET_EXCEEDED', message: 'Search result budget exceeded; narrow the query' });
    expect(db.prepare('SELECT id FROM search_snapshots WHERE grant_id=?').all(grant.grant.id)).toEqual([]);
    const narrow = await withAccessToken(grant.token, () => searchArchivePage({ from: 'budget@example.invalid', dateFrom: '2027-01-01' }));
    expect(narrow.total).toBe(0);
    db.exec("DELETE FROM emails WHERE from_address='budget@example.invalid'");
  }, 120_000);
  it('reports account-scoped source observations and rolls back oversized metadata instead of dropping a result', async () => {
    const f = fixture(1);
    getDatabase().prepare("INSERT INTO message_sources(account_id,folder_id,epoch,remote_id,email_id,present) VALUES(1,'INBOX','7','8',?,1)").run(f.first+1);
    const page = await withAccessToken(f.token, () => searchArchivePage(f.query));
    expect(page.emails[0].sources).toEqual([{ folderId: 'INBOX', folderName: 'INBOX', epoch: '7', remoteId: '8', present: true, cursorRevision: null, observedAt: null }]);
    getDatabase().prepare('UPDATE emails SET subject=? WHERE id=?').run('x'.repeat(SNAPSHOT_LIMITS.itemBytes+1), f.first+1);
    // Direct ID selection avoids relying on tokenization of the oversized single word.
    await expect(withAccessToken(f.token, () => searchArchivePage({ from: 'sender@example.invalid' }))).rejects.toMatchObject({ code: 'SEARCH_BUDGET_EXCEEDED' });
    expect(getDatabase().prepare('SELECT id FROM search_snapshots WHERE grant_id=?').all(f.grant.id)).toEqual([]);
  });
});
