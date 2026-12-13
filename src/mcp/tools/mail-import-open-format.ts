import { z } from 'zod';
import { secureTool } from '../../security/tool-policy.js';
import { importOpenArchive } from '../../storage/services/archive-open-format.js';

const Input = z.object({ accountId: z.number().int().positive(), directory: z.string().min(1).max(4096) });

export const mailImportOpenFormatTool = secureTool({
  definition: {
    name: 'mail_import_open_format',
    description: 'Import a private IntentMail EML, Maildir, or mbox archive from the configured exports directory. Import is account-scoped, idempotent by source identity and validates each original SHA-256 before storing it. Malformed items are reported individually.',
    inputSchema: { type: 'object' as const, properties: {
      accountId: { type: 'integer', minimum: 1, description: 'Authorized destination account ID' },
      directory: { type: 'string', minLength: 1, maxLength: 4096, description: 'Archive directory inside the configured private exports directory' },
    }, required: ['accountId', 'directory'] },
  },
  handler: async (args: unknown) => {
    const input = Input.parse(args); const result = await importOpenArchive(input.accountId, input.directory);
    return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
  },
});
