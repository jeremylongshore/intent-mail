import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'intentmail-access-'));
const oldMask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const { initDatabase, getDatabase, closeDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { issueAccessGrant, listAccessGrants, revokeAccessGrant, withAccessToken, withAccount, requireAccount, requireAccess, hasAccessContext, CAPABILITIES } = await import('./access.js');

beforeAll(async () => {
  await initDatabase(); runMigrations();
  getDatabase().exec(`INSERT INTO accounts (id, provider, backend, email) VALUES
    (1, 'imap', 'imap', 'one@example.invalid'), (2, 'imap', 'imap', 'two@example.invalid');`);
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => { closeDatabase(); process.umask(oldMask); rmSync(root, { recursive: true, force: true }); });
const issue = (accountIds = [1]) => issueAccessGrant({ label: 'synthetic operator', accountIds });

describe('durable account-scoped credentials', () => {
  it('defaults to read-only, persists hashes only and never exposes them in metadata', async () => {
    const { token, grant } = issue();
    expect(grant.capabilities).toEqual(['read']);
    expect(grant.accountIds).toEqual([1]);
    expect(token).toMatch(/^im1_[A-Za-z0-9_-]{43}$/);
    const row = getDatabase().prepare('SELECT * FROM access_grants WHERE id = ?').get(grant.id);
    expect(JSON.stringify(row)).not.toContain(token);
    expect(JSON.stringify(listAccessGrants())).not.toMatch(/token_hash|im1_/);
    await withAccessToken(token, () => {
      expect(requireAccess('read').id).toBe(grant.id);
      expect(requireAccount()).toBe(1);
      for (const cap of CAPABILITIES.filter(c => c !== 'read')) expect(() => requireAccess(cap)).toThrow('Access denied');
    });
  });

  it('denies unauthenticated, malformed, unknown and capability-snapshot callers', async () => {
    expect(hasAccessContext()).toBe(false);
    expect(() => requireAccess('read')).toThrow('Access denied');
    expect(() => requireAccount(1)).toThrow('Access denied');
    for (const token of ['', 'admin', `im1_${'x'.repeat(43)}`, { capabilities: ['send'], accountIds: [1] }]) {
      const operation = vi.fn();
      await expect(withAccessToken(token as string, operation)).rejects.toThrow('Access denied');
      expect(operation).not.toHaveBeenCalled();
    }
  });

  it('validates all issuance input atomically and never grants a wildcard', () => {
    const count = listAccessGrants().length;
    for (const accountIds of [[], [1, 1], [1, 999], [-1], [1.1], [NaN]]) {
      expect(() => issue(accountIds)).toThrow();
    }
    for (const capabilities of [[], ['read', 'read'], ['*'], ['admin']]) {
      expect(() => issueAccessGrant({ label: 'invalid', accountIds: [1], capabilities: capabilities as ['read'] })).toThrow();
    }
    for (const expiresAt of [NaN, Infinity, Date.now() - 1, Date.now() + 367 * 86_400_000]) {
      expect(() => issueAccessGrant({ label: 'invalid', accountIds: [1], expiresAt })).toThrow();
    }
    for (const label of ['', '  ', 'unsafe\nlabel', 'x'.repeat(121)]) expect(() => issueAccessGrant({ label, accountIds: [1] })).toThrow();
    expect(listAccessGrants()).toHaveLength(count);
  });

  it('permits explicit account-registration bootstrap without mailbox access', async () => {
    const { token } = issueAccessGrant({ label: 'bootstrap', accountIds: [], capabilities: ['manage-accounts'] });
    await withAccessToken(token, () => {
      expect(requireAccess('manage-accounts').accountIds).toEqual([]);
      expect(() => requireAccess('read')).toThrow('Access denied');
      expect(() => requireAccount(1)).toThrow('Access denied');
    });
  });

  it('requires an explicit selection for multiple accounts and prevents scope widening', async () => {
    const { token } = issue([1, 2]);
    await withAccessToken(token, async () => {
      expect(() => requireAccount()).toThrow('Access denied');
      for (const id of [0, -1, 1.5, NaN, 999]) expect(() => requireAccount(id)).toThrow('Access denied');
      await withAccount(1, async () => {
        expect(requireAccount()).toBe(1);
        expect(() => requireAccount(2)).toThrow('Access denied');
        await expect(withAccount(2, () => 'other')).rejects.toThrow('Access denied');
      });
      expect(requireAccount(2)).toBe(2);
    });
    await withAccessToken(issue().token, () => expect(() => requireAccount(2)).toThrow('Access denied'));
  });

  it('isolates concurrent async contexts and cleans up after exceptions', async () => {
    const tokens = [issue([1]).token, issue([2]).token];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const first = withAccessToken(tokens[0], async () => { await gate; expect(requireAccount()).toBe(1); });
    await withAccessToken(tokens[1], async () => {
      await Promise.resolve(); expect(requireAccount()).toBe(2); release();
    });
    await first;
    await expect(withAccessToken(tokens[0], () => { throw new Error('fixture'); })).rejects.toThrow('fixture');
    expect(hasAccessContext()).toBe(false);
  });

  it('revokes immediately on subsequent boundaries and suppresses in-flight responses', async () => {
    const { token, grant } = issue();
    await expect(withAccessToken(token, async () => {
      requireAccess('read');
      await Promise.resolve();
      expect(revokeAccessGrant(grant.id)).toBe(true);
      expect(revokeAccessGrant(grant.id)).toBe(true);
      expect(() => requireAccess('read')).toThrow('Access denied');
      return 'must never reach client';
    })).rejects.toThrow('Access denied');
    await expect(withAccessToken(token, () => 'later')).rejects.toThrow('Access denied');
    expect(revokeAccessGrant('0'.repeat(32))).toBe(false);
    expect(() => revokeAccessGrant('invalid')).toThrow('Invalid credential ID');
  });

  it('expires, removes account grants and disables account use without stale caches', async () => {
    const { token, grant } = issue();
    await withAccessToken(token, () => {
      getDatabase().prepare('UPDATE accounts SET is_active = 0 WHERE id = 1').run();
      try { expect(() => requireAccount()).toThrow('Access denied'); }
      finally { getDatabase().prepare('UPDATE accounts SET is_active = 1 WHERE id = 1').run(); }
      expect(requireAccount()).toBe(1);
      getDatabase().prepare('DELETE FROM access_grant_accounts WHERE grant_id = ?').run(grant.id);
      expect(() => requireAccount()).toThrow('Access denied');
    });
    const another = issue();
    vi.spyOn(Date, 'now').mockReturnValue(another.grant.expiresAt);
    await expect(withAccessToken(another.token, () => 'expired')).rejects.toThrow('Access denied');
  });

  it('fails closed on corrupted capabilities and keeps returned grants immutable', async () => {
    const { token, grant } = issue();
    expect(() => (grant.accountIds as number[]).push(2)).toThrow();
    expect(() => (grant.capabilities as string[]).push('send')).toThrow();
    getDatabase().prepare('UPDATE access_grants SET capabilities = ? WHERE id = ?').run('["*"]', grant.id);
    await expect(withAccessToken(token, () => 'forbidden')).rejects.toThrow('Access denied');
    // Remove the intentionally corrupt record before metadata-list tests.
    getDatabase().prepare('DELETE FROM access_grants WHERE id = ?').run(grant.id);
  });

  it('keeps revocation across database close/reopen', async () => {
    const { token, grant } = issue();
    revokeAccessGrant(grant.id);
    closeDatabase(); await initDatabase(); runMigrations();
    await expect(withAccessToken(token, () => 'forbidden')).rejects.toThrow('Access denied');
    expect(listAccessGrants().find(g => g.id === grant.id)?.revokedAt).not.toBeNull();
  });
});
