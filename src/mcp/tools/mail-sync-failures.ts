import { z } from 'zod';
import { secureTool } from '../../security/tool-policy.js';
import { listSyncFailures } from '../../sync/quarantine.js';

const listInput = z.object({ accountId: z.number().int().positive(), afterId: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(500).optional(), includeResolved: z.boolean().optional() });
const result = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
export const mailSyncFailuresTool = secureTool({
  definition: { name: 'mail_sync_failures', description: 'List failed message identities and retry status for an authorized account; no message bodies or provider error text.',
    inputSchema: { type: 'object' as const, properties: {
      afterId: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 500 }, includeResolved: { type: 'boolean' },
    } } },
  handler: async (args: unknown) => { const input = listInput.parse(args); return result(listSyncFailures(input.accountId, input)); },
});
