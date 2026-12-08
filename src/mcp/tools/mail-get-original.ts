import { z } from 'zod';
import { secureTool } from '../../security/tool-policy.js';
import { readOriginalChunk } from '../../storage/services/source-archive.js';

const account = z.number().int().positive();
const readInput = z.object({ accountId: account, sourceId: account, offset: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).max(1048576).optional() });
const result = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });

export const mailGetOriginalTool = secureTool({
  definition: { name: 'mail_get_original', description: 'Read a base64 chunk of a preserved original without contacting the provider. Every call verifies the entire original SHA-256; follow nextOffset until null.',
    inputSchema: { type: 'object' as const, properties: { sourceId: { type: 'integer', minimum: 1 }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 1048576 } }, required: ['sourceId'] } },
  handler: async (args: unknown) => { const input = readInput.parse(args); return result(readOriginalChunk(input.accountId, input.sourceId, input)); },
});
