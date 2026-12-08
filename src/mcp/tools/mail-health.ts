import { z } from 'zod';
import { secureTool } from '../../security/tool-policy.js';
import { accountHealth } from '../../sync/health.js';

export const mailHealthTool = secureTool({
  definition: {
    name: 'mail_health',
    description: 'Read content-free account coverage, durable sync freshness, queue, disk and reported recovery evidence. Does not contact providers or repair state.',
    inputSchema: { type: 'object', properties: {} },
  },
  handler: async (args: unknown) => {
    const { accountId } = z.object({ accountId: z.number().int().positive() }).parse(args);
    return { content: [{ type: 'text' as const, text: JSON.stringify(accountHealth(accountId)) }] };
  },
});
