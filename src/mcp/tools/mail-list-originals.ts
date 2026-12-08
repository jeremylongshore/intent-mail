import { z } from 'zod';
import { secureTool } from '../../security/tool-policy.js';
import { listSourceArchives } from '../../storage/services/source-archive.js';

const account = z.number().int().positive();
const listInput = z.object({ accountId: account, emailId: account.optional(), afterId: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).max(500).optional() });
const result = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });

export const mailListOriginalsTool = secureTool({
  definition: { name: 'mail_list_originals', description: 'Inspect preserved original versions, provenance, verified blob availability and attachment availability for an authorized account. Includes originals retained after parse failures.',
    inputSchema: { type: 'object' as const, properties: { emailId: { type: 'integer', minimum: 1 }, afterId: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 500 } } } },
  handler: async (args: unknown) => { const input = listInput.parse(args); return result(listSourceArchives(input.accountId, input)); },
});
