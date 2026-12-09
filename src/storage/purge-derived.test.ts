/** Real digest/cache/database/purge flow; only the model answers are synthetic and delayed. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../ai/inbox-triage.js', () => ({ batchTriage: async (emails: Array<{ id: number }>) => ({
  results: emails.map(e => ({ emailId: e.id, priority: 'P3', actionType: 'review', urgencySignals: [], reason: 'synthetic' })),
}) }));
vi.mock('../ai/summarizer.js', () => ({ summarizeThread: vi.fn(), summarizeEmail: vi.fn() }));
const root = mkdtempSync(join(tmpdir(), 'intentmail-purge-derived-')); const mask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const { initDatabase, getDatabase, closeDatabase } = await import('./database.js');
const { runMigrations } = await import('./migrations.js');
const { createAccount } = await import('./services/account-storage.js');
const { upsertEmail } = await import('./services/email-storage.js');
const { approveFixtureAccount } = await import('../../tests/helpers/account-permissions.js');
const { purgeFixtureArchive } = await import('../../tests/helpers/archive-purge.js');
const { issueAccessGrant, withAccessToken, withAccount } = await import('../security/access.js');
const { EmailProvider } = await import('../types/account.js');
const { buildDailyDigest } = await import('../ai/daily-digest.js');
const { summarizeThread, summarizeEmail } = await import('../ai/summarizer.js');
beforeAll(async () => { await initDatabase(); runMigrations(); });
afterAll(() => { closeDatabase(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });

describe('purge of derived thread summaries', () => {
  it('invalidates cached and in-flight summaries when a non-representative thread member is purged', async () => {
    const owner = createAccount({ provider: EmailProvider.IMAP, email: 'digest@example.invalid' }); approveFixtureAccount(owner.id);
    const older = upsertEmail({ accountId: owner.id, providerMessageId: 'older', threadId: 'thread', from: { address: '' }, to: [], subject: 'older', date: '2026-12-07' });
    const newer = upsertEmail({ accountId: owner.id, providerMessageId: 'newer', threadId: 'thread', from: { address: '' }, to: [], subject: 'newer', date: '2026-12-08' });
    const grant = issueAccessGrant({ label: 'digest reader', accountIds: [owner.id], capabilities: ['read', 'ai'] });
    const run = () => withAccessToken(grant.token, () => withAccount(owner.id, () => buildDailyDigest({ accountId: owner.id, useCache: true })));
    let started!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; }); const gate = new Promise<void>(resolve => { release = resolve; });
    const summary = { oneLiner: 'CANARY_PURGED_THREAD_CONTENT', keyPoints: ['CANARY_PURGED_THREAD_CONTENT'], actionItems: [], sentiment: 'neutral' as const, category: 'fyi' as const };
    vi.mocked(summarizeThread).mockImplementationOnce(async () => { started(); await gate; return summary; });
    const pending = run(); const rejected = expect(pending).rejects.toMatchObject({ code: 'ARCHIVE_CHANGED' }); await entered;
    // Existing cache keyed by the retained representative can still contain the older member.
    getDatabase().prepare('INSERT INTO digest_cache(email_id,updated_at,payload) VALUES(?,?,?)').run(newer.id, newer.updatedAt, JSON.stringify(summary));
    await purgeFixtureArchive(owner.id, { emailIds: [older.id] }); release(); await rejected;
    expect(getDatabase().prepare('SELECT * FROM digest_cache').all()).toEqual([]);
    vi.mocked(summarizeEmail).mockResolvedValueOnce({ ...summary, oneLiner: 'Retained message only', keyPoints: [] });
    const refreshed = await run(); expect(refreshed.stats.total).toBe(1);
    expect(JSON.stringify(refreshed)).not.toContain('CANARY_PURGED_THREAD_CONTENT');
    expect(getDatabase().prepare('SELECT COUNT(*) n FROM digest_cache').get()).toEqual({ n: 1 });
  });
});
