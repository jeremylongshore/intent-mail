import { z } from 'zod';
import { secureTool } from '../../security/tool-policy.js';
import { rebuildMessageEvidence } from '../../storage/services/message-groups.js';
import { runAccountMaintenance } from '../../sync/account-lease.js';
const input = z.object({ accountId: z.number().int().positive(), limit: z.number().int().min(1).max(500).default(100), refreshEmailId: z.number().int().positive().optional() });
export const mailGroupingRebuildTool = secureTool({
  definition: { name: 'mail_grouping_rebuild', description: 'Resume bounded local grouping evidence extraction from preserved originals. Requires read and sync. Repeat until remaining is zero; no provider requests or mailbox changes. Shares the account sync lease.',
    inputSchema: { type: 'object' as const, properties: { limit: { type: 'integer', minimum: 1, maximum: 500 },
      refreshEmailId: { type: 'integer', minimum: 1, description: 'Explicitly requeue this account-owned email after repairing its source bytes.' } } } },
  handler: async (args: unknown) => { const value = input.parse(args); const result = await runAccountMaintenance(value.accountId,
    () => rebuildMessageEvidence(value.accountId, value.limit, value.refreshEmailId)); return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] }; },
});
