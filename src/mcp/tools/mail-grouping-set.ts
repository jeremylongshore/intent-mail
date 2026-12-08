import { z } from 'zod';
import { secureTool } from '../../security/tool-policy.js';
import { setMessageGrouping } from '../../storage/services/message-groups.js';
const input = z.object({ accountId: z.number().int().positive(), emailId: z.number().int().positive(), expectedRevision: z.number().int().nonnegative(),
  duplicatesEnabled: z.boolean(), threadsEnabled: z.boolean() });
export const mailGroupingSetTool = secureTool({
  definition: { name: 'mail_grouping_set', description: 'Separate or restore a message in automatic duplicate/thread displays. Use its current overrideRevision as expectedRevision. Changes only local display preferences, preserving originals and provider identities.',
    inputSchema: { type: 'object' as const, properties: { emailId: { type: 'integer', minimum: 1 }, expectedRevision: { type: 'integer', minimum: 0 },
      duplicatesEnabled: { type: 'boolean' }, threadsEnabled: { type: 'boolean' } }, required: ['emailId', 'expectedRevision', 'duplicatesEnabled', 'threadsEnabled'] } },
  handler: async (args: unknown) => { const value = input.parse(args); return { content: [{ type: 'text' as const,
    text: JSON.stringify(setMessageGrouping(value.emailId, value)) }] }; },
});
