import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'intentmail-provider-actions-'));
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const fakeProvider = vi.hoisted(() => ({
  provider: 'gmail', backend: 'gmail-api', accountId: 1, email: 'fixture@example.invalid',
  gmail: { modifyMessageLabels: vi.fn(async () => ({})) },
}));
vi.mock('./provider-client.js', () => ({ getProviderClientForAccount: vi.fn(async () => fakeProvider) }));

const { initDatabase, closeDatabase, getDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { issueAccessGrant, withAccessToken } = await import('../security/access.js');
const { flagAction, archiveAction, previewEmailAction, rollbackProviderAction } = await import('./email-actions.js');
const { listProviderActionReceipts, startProviderActionReceipt, providerActionSucceeded } = await import('../storage/services/provider-action-receipts.js');
let writeToken: string;
let readToken: string;

beforeAll(async () => {
  await initDatabase(); runMigrations();
  getDatabase().exec(`INSERT INTO accounts (id,provider,backend,email) VALUES (1,'gmail','gmail-api','fixture@example.invalid');
    INSERT INTO emails (id,account_id,provider_message_id,from_address,to_addresses,subject,date,flags,labels)
    VALUES (11,1,'synthetic-provider-id','sender@example.invalid','[]','synthetic subject','2026-01-01','SEEN','["INBOX"]');`);
  (await import('../../tests/helpers/account-permissions.js')).approveFixtureAccount(1);
  writeToken = issueAccessGrant({ label: 'synthetic writer', accountIds: [1], capabilities: ['read', 'write'] }).token;
  readToken = issueAccessGrant({ label: 'synthetic reader', accountIds: [1], capabilities: ['read'] }).token;
});
afterAll(() => { closeDatabase(); rmSync(root, { recursive: true, force: true }); });

describe('provider action receipts', () => {
  it('previews an action without provider requests, receipts, or local mutation', async () => {
    getDatabase().prepare('UPDATE emails SET flags=?,labels=? WHERE id=11').run('SEEN', '["INBOX"]');
    const beforeReceipts = listProviderActionReceipts(11).length;
    const beforeCalls = fakeProvider.gmail.modifyMessageLabels.mock.calls.length;
    const preview = await withAccessToken(writeToken, () => previewEmailAction(11, 'archive'));
    expect(preview.labels).toEqual([]);
    expect(preview.staged).toBe(false);
    expect(listProviderActionReceipts(11)).toHaveLength(beforeReceipts);
    expect(fakeProvider.gmail.modifyMessageLabels).toHaveBeenCalledTimes(beforeCalls);
    expect(getDatabase().prepare('SELECT labels FROM emails WHERE id=11').get()).toEqual({ labels: '["INBOX"]' });
  });

  it('records provider success before local completion and returns a receipt ID', async () => {
    const state = await withAccessToken(writeToken, () => flagAction(11, true));
    expect(state.receiptId).toBeGreaterThan(0);
    expect(state.flags).toContain('FLAGGED');
    expect(listProviderActionReceipts(11)).toMatchObject([{ id: state.receiptId, provider: 'gmail', operation: 'flag', state: 'complete', errorCode: null }]);
    expect(JSON.stringify(listProviderActionReceipts(11))).not.toContain('synthetic-provider-id');
    expect(JSON.stringify(listProviderActionReceipts(11))).not.toContain('synthetic subject');
  });

  it('records provider refusal without leaking provider error text and leaves local state unchanged', async () => {
    fakeProvider.gmail.modifyMessageLabels.mockRejectedValueOnce(Object.assign(new Error('SECRET_CANARY provider detail'), { code: 'UNSAFE_PROVIDER_TEXT' }));
    await expect(withAccessToken(writeToken, () => archiveAction(11))).rejects.toThrow('Provider action failed');
    const receipts = listProviderActionReceipts(11);
    expect(receipts[0]).toMatchObject({ operation: 'archive', state: 'failed', errorCode: 'ACTION_FAILED' });
    expect(JSON.stringify(receipts)).not.toContain('SECRET_CANARY');
    expect(getDatabase().prepare('SELECT labels FROM emails WHERE id=11').get()).toEqual({ labels: '["INBOX"]' });
  });

  it('does not overwrite a newer local edit after the provider accepts an action', async () => {
    fakeProvider.gmail.modifyMessageLabels.mockImplementationOnce(async () => {
      getDatabase().prepare('UPDATE emails SET labels=? WHERE id=11').run('["INBOX","Important"]');
      return {};
    });
    let failure: unknown;
    try { await withAccessToken(writeToken, () => archiveAction(11)); } catch (error) { failure = error; }
    expect(failure).toMatchObject({ code: 'ACTION_STALE_STATE' });
    expect(getDatabase().prepare('SELECT labels FROM emails WHERE id=11').get()).toEqual({ labels: '["INBOX","Important"]' });
    expect(listProviderActionReceipts(11)[0]).toMatchObject({ operation: 'archive', state: 'local_sync_failed', errorCode: 'ACTION_STALE_STATE' });
  });

  it('keeps provider acceptance visible if local completion was interrupted', async () => {
    const attempt = await withAccessToken(writeToken, () => {
      const receipt = startProviderActionReceipt(11, 'flag');
      providerActionSucceeded(receipt.id);
      return receipt;
    });
    expect(listProviderActionReceipts(11)[0]).toMatchObject({ id: attempt.id, state: 'provider_succeeded' });
  });

  it('does not create an action receipt for a read-only caller', async () => {
    const before = listProviderActionReceipts(11).length;
    await expect(withAccessToken(readToken, () => flagAction(11, false))).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(listProviderActionReceipts(11)).toHaveLength(before);
  });

  it('dry-runs provider rollback without writes, then records the actual compensation result', async () => {
    const action = await withAccessToken(writeToken, () => archiveAction(11));
    const beforeCalls = fakeProvider.gmail.modifyMessageLabels.mock.calls.length;
    const preview = await withAccessToken(writeToken, () => rollbackProviderAction(action.receiptId!, true));
    expect(preview.labels).toContain('INBOX');
    expect(fakeProvider.gmail.modifyMessageLabels).toHaveBeenCalledTimes(beforeCalls);
    const restored = await withAccessToken(writeToken, () => rollbackProviderAction(action.receiptId!));
    expect(restored.labels).toContain('INBOX');
    const receipts = listProviderActionReceipts(11);
    expect(receipts[0]).toMatchObject({ operation: 'rollback', parentReceiptId: action.receiptId, state: 'complete' });
    expect(fakeProvider.gmail.modifyMessageLabels).toHaveBeenLastCalledWith('synthetic-provider-id', ['INBOX'], []);
  });

  it('records stale-state and provider compensation failures per rollback attempt', async () => {
    const action = await withAccessToken(writeToken, () => archiveAction(11));
    getDatabase().prepare('UPDATE emails SET labels=? WHERE id=11').run('["INBOX","Important"]');
    await expect(withAccessToken(writeToken, () => rollbackProviderAction(action.receiptId!))).rejects.toMatchObject({ code: 'ACTION_STALE_STATE' });
    expect(listProviderActionReceipts(11)[0]).toMatchObject({ operation: 'rollback', state: 'compensation_failed', errorCode: 'ACTION_STALE_STATE' });
    getDatabase().prepare('UPDATE emails SET labels=? WHERE id=11').run('["INBOX"]');
    const next = await withAccessToken(writeToken, () => archiveAction(11));
    fakeProvider.gmail.modifyMessageLabels.mockRejectedValueOnce(new Error('PRIVATE_PROVIDER_CANARY'));
    await expect(withAccessToken(writeToken, () => rollbackProviderAction(next.receiptId!))).rejects.toMatchObject({ code: 'OPERATION_FAILED' });
    expect(listProviderActionReceipts(11)[0]).toMatchObject({ operation: 'rollback', state: 'compensation_failed', errorCode: 'ACTION_FAILED' });
    expect(JSON.stringify(listProviderActionReceipts(11))).not.toContain('PRIVATE_PROVIDER_CANARY');
  });
});
