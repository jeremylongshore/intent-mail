import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { accessFixture } from '../../../tests/helpers/access.js';
import { issueAccessGrant, withAccessToken } from '../../security/access.js';

let db: ReturnType<typeof accessFixture>;
let token: string;
vi.mock('../../storage/database.js', () => ({ getDatabase: () => db }));
const rollback = vi.hoisted(() => vi.fn());
vi.mock('../../connectors/email-actions.js', () => ({ rollbackProviderAction: rollback }));
vi.mock('../../storage/services/rollback.js', () => ({
  executeRollback: vi.fn(), rollbackRule: vi.fn(), rollbackEmail: vi.fn(), previewRollback: vi.fn(), getRollbackStats: vi.fn(),
}));
import { mailRollbackTool } from './mail-rollback.js';

beforeAll(() => {
  db = accessFixture([1], [7]);
  token = issueAccessGrant({ label: 'synthetic rollback writer', accountIds: [1], capabilities: ['read', 'write'] }).token;
});
afterAll(() => db.close());

describe('provider action rollback tool', () => {
  it('routes receipt rollback and returns its actual receipt ID', async () => {
    rollback.mockResolvedValueOnce({ emailId: 7, provider: 'gmail', isRead: true, flagged: false, labels: ['INBOX'], flags: ['SEEN'], staged: false, receiptId: 81 });
    const response = await withAccessToken(token, () => mailRollbackTool.handler({ providerActionReceiptId: 44, dryRun: false }));
    expect(rollback).toHaveBeenCalledWith(44, false);
    expect(JSON.parse(response.content[0].text)).toMatchObject({ success: true, dryRun: false, providerActionResult: { receiptId: 81 } });
  });

  it('returns the failed compensation receipt ID without provider details', async () => {
    rollback.mockRejectedValueOnce(Object.assign(new Error('PRIVATE_PROVIDER_FAILURE'), { code: 'COMPENSATION_FAILED', receiptId: 82 }));
    const response = await withAccessToken(token, () => mailRollbackTool.handler({ providerActionReceiptId: 44, dryRun: false }));
    expect(JSON.parse(response.content[0].text)).toMatchObject({ success: false, receiptId: 82, message: 'Rollback failed: Operation failed' });
    expect(response.content[0].text).not.toContain('PRIVATE_PROVIDER_FAILURE');
  });
});
