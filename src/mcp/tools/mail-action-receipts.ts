import { z } from 'zod';
import { secureTool } from '../../security/tool-policy.js';
import { listProviderActionReceipts } from '../../storage/services/provider-action-receipts.js';

const Input = z.object({ emailId: z.number().int().positive(), limit: z.number().int().min(1).max(100).default(25) });
const Output = z.object({ schemaVersion: z.literal(1), receipts: z.array(z.object({
  id: z.number().int().positive(), accountId: z.number().int().positive(), emailId: z.number().int().positive(),
  provider: z.enum(['gmail', 'outlook', 'imap']), operation: z.string(), parentReceiptId: z.number().int().positive().nullable(), state: z.string(), errorCode: z.string().nullable(),
  createdAt: z.number().int(), updatedAt: z.number().int(), completedAt: z.number().int().nullable(),
})) });

export const mailActionReceiptsTool = secureTool({
  definition: {
    name: 'mail_action_receipts',
    description: 'List content-free provider action attempt/result receipts for one authorized message, including failed and interrupted writes.',
    inputSchema: { type: 'object' as const, properties: {
      emailId: { type: 'number', description: 'Local message ID whose action receipts to inspect' },
      limit: { type: 'number', description: 'Maximum recent receipts (1–100, default 25)' },
    }, required: ['emailId'] },
  },
  handler: async (args: unknown) => {
    const input = Input.parse(args);
    const output = Output.parse({ schemaVersion: 1, receipts: listProviderActionReceipts(input.emailId, input.limit) });
    return { content: [{ type: 'text' as const, text: JSON.stringify(output, null, 2) }] };
  },
});
