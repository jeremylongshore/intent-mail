import { z } from 'zod';
import { secureTool } from '../../security/tool-policy.js';
import { resumeAccountSync } from '../../sync/schedule.js';

const input = z.object({ accountId: z.number().int().positive() });
export const mailSyncResumeTool = secureTool({
  definition: { name: 'mail_sync_resume', description: 'Resume a failed account after credential or configuration repair. Requires sync permission. Preserves provider deadlines, cursors and failed-message quarantine.',
    inputSchema: { type: 'object' as const, properties: {} } },
  handler: async (args: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(resumeAccountSync(input.parse(args).accountId)) }] }),
});
