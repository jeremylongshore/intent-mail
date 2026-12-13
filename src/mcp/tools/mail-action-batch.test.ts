import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { accessFixture } from '../../../tests/helpers/access.js';
import { issueAccessGrant, withAccessToken } from '../../security/access.js';

let db: ReturnType<typeof accessFixture>;
let writer: string; let reader: string;
vi.mock('../../storage/database.js', () => ({ getDatabase: () => db }));
const action = vi.hoisted(() => ({
  performEmailAction: vi.fn(), previewEmailAction: vi.fn(),
}));
vi.mock('../../connectors/email-actions.js', () => action);
import { mailActionBatchTool } from './mail-action-batch.js';

const call = (token: string, args: unknown) => withAccessToken(token, () => mailActionBatchTool.handler(args));
const state = (emailId: number, receiptId?: number) => ({ emailId, provider: 'gmail', isRead: true, flagged: true,
  labels: ['INBOX'], flags: ['SEEN', 'FLAGGED'], staged: false, ...(receiptId === undefined ? {} : { receiptId }) });

beforeAll(() => {
  db = accessFixture([1], [7, 8]);
  writer = issueAccessGrant({ label: 'synthetic batch writer', accountIds: [1], capabilities: ['read', 'write'] }).token;
  reader = issueAccessGrant({ label: 'synthetic batch reader', accountIds: [1], capabilities: ['read'] }).token;
});
afterAll(() => db.close());
beforeEach(() => {
  vi.clearAllMocks();
  action.previewEmailAction.mockImplementation((id: number) => state(id));
  action.performEmailAction.mockImplementation(async (id: number) => {
    if (id === 8) throw Object.assign(new Error('SECRET_PROVIDER_DETAIL'), { code: 'UNSAFE_PROVIDER_TEXT', receiptId: 902 });
    return state(id, 901);
  });
});

describe('mail_action_batch', () => {
  it('returns per-message receipts and safe errors for partial provider success', async () => {
    const response = await call(writer, { emailIds: [7, 8], op: 'flag' });
    const output = JSON.parse(response.content[0].text);
    expect(output.results).toEqual([
      expect.objectContaining({ emailId: 7, success: true, receiptId: 901 }),
      { emailId: 8, success: false, receiptId: 902, errorCode: 'OPERATION_FAILED' },
    ]);
    expect(response.content[0].text).not.toContain('SECRET_PROVIDER_DETAIL');
  });

  it('dry-run only previews and performs no action writes', async () => {
    const response = await call(writer, { emailIds: [7, 8], op: 'archive', dryRun: true });
    expect(JSON.parse(response.content[0].text)).toMatchObject({ dryRun: true, results: [{ success: true }, { success: true }] });
    expect(action.previewEmailAction).toHaveBeenCalledTimes(2);
    expect(action.performEmailAction).not.toHaveBeenCalled();
  });

  it('rejects read-only grants and duplicate IDs', async () => {
    await expect(call(reader, { emailIds: [7], op: 'flag' })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await expect(call(writer, { emailIds: [7, 7], op: 'flag' })).rejects.toThrow();
  });
});
