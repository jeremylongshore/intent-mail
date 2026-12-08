import { z } from 'zod';
import { secureTool } from '../../security/tool-policy.js';
import { getSyncSchedule } from '../../sync/schedule.js';

const input = z.object({ accountId: z.number().int().positive() });
export const mailSyncScheduleTool = secureTool({
  definition: { name: 'mail_sync_schedule', description: 'Inspect account sync admission, failure code and retry deadline without fetching mail or exposing credentials.',
    inputSchema: { type: 'object' as const, properties: {} } },
  handler: async (args: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(getSyncSchedule(input.parse(args).accountId)) }] }),
});
