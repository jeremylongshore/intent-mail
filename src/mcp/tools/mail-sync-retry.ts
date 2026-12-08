import { z } from 'zod';
import { secureTool } from '../../security/tool-policy.js';
import { retrySyncItem } from '../../sync/quarantine.js';

const retryInput = z.object({ accountId: z.number().int().positive(), failureId: z.number().int().positive() });
export const mailSyncRetryTool = secureTool({
  definition: { name: 'mail_sync_retry', description: 'Queue one failed message for retry during the next normal sync. Requires sync permission. Does not send mail or bypass throttling.',
    inputSchema: { type: 'object' as const, properties: { failureId: { type: 'integer', minimum: 1 } }, required: ['failureId'] } },
  handler: async (args: unknown) => {
    const input = retryInput.parse(args);
    return { content: [{ type: 'text' as const, text: JSON.stringify(retrySyncItem(input.accountId, input.failureId)) }] };
  },
});
