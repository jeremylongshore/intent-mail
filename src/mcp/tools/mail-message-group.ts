import { z } from 'zod';
import { secureTool } from '../../security/tool-policy.js';
import { getMessageGroup } from '../../storage/services/message-groups.js';
const input = z.object({ emailId: z.number().int().positive(), kind: z.enum(['duplicates', 'thread']),
  accountIds: z.array(z.number().int().positive()).min(1).max(50).optional() }).strict();
export const mailMessageGroupTool = secureTool({
  definition: { name: 'mail_message_group', description: 'Explain duplicate or thread membership while retaining every source copy. Defaults to the anchor account; cross-account grouping requires an explicit authorized accountIds list. Subject or body similarity alone never joins messages.',
    inputSchema: { type: 'object' as const, properties: { emailId: { type: 'integer', minimum: 1 }, kind: { type: 'string', enum: ['duplicates', 'thread'] },
      accountIds: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'integer', minimum: 1 } } }, required: ['emailId', 'kind'], additionalProperties: false } },
  handler: async (args: unknown) => { const value = input.parse(args); return { content: [{ type: 'text' as const,
    text: JSON.stringify(getMessageGroup(value.emailId, value.kind, value.accountIds)) }] }; },
});
