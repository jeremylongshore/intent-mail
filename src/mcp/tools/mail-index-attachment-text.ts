import { z } from 'zod';
import { secureTool } from '../../security/tool-policy.js';
import { indexAttachmentText } from '../../storage/services/attachment-text-index.js';

const Input = z.object({ accountId: z.number().int().positive(), limit: z.number().int().min(1).max(100).default(20), rebuild: z.boolean().default(false) });

export const mailIndexAttachmentTextTool = secureTool({
  definition: {
    name: 'mail_index_attachment_text',
    description: 'Opt in to bounded, local text extraction for preserved text/plain, text/csv, and PDF attachment bytes. Requires the account policy attachmentTextSearch=true and sync capability. Unsupported formats are never unpacked; parser work runs in a memory-limited child with a deadline. The result contains counts and safe error codes, never extracted text.',
    inputSchema: { type: 'object' as const, properties: {
      accountId: { type: 'integer', minimum: 1, description: 'Authorized account whose local attachments may be indexed' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum attachments processed in this run' },
      rebuild: { type: 'boolean', description: 'Clear derived attachment text for this account and rebuild the bounded index' },
    }, required: ['accountId'] },
  },
  handler: async (args: unknown) => {
    const input = Input.parse(args); const result = await indexAttachmentText(input.accountId, input);
    return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
  },
});
