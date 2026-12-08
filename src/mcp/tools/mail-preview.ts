import { z } from 'zod';
import { secureTool } from '../../security/tool-policy.js';
import { mailPreview } from '../../security/mail-preview.js';

export const mailPreviewTool = secureTool({
  definition: {
    name: 'mail_preview',
    description: 'Read an untrusted local message as text and sanitized HTML. Remote resources and active links are removed; external URLs require explicit user opening. Attachment metadata only; no provider fetch.',
    inputSchema: { type: 'object', properties: { emailId: { type: 'integer', minimum: 1 } }, required: ['emailId'] },
  },
  handler: async (args: unknown) => {
    const { emailId } = z.object({ emailId: z.number().int().positive() }).parse(args);
    return { content: [{ type: 'text' as const, text: JSON.stringify(mailPreview(emailId)) }] };
  },
});
