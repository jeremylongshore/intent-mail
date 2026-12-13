import { z } from 'zod';
import { secureTool } from '../../security/tool-policy.js';
import { exportOpenArchive } from '../../storage/services/archive-open-format.js';

const Input = z.object({
  accountId: z.number().int().positive(),
  format: z.enum(['eml', 'maildir', 'mbox']),
  outputDir: z.string().optional(),
});
const Output = z.object({
  directory: z.string(), manifestPath: z.string(), format: z.enum(['eml', 'maildir', 'mbox']),
  exportedOriginals: z.number().int().nonnegative(), errors: z.array(z.object({ sourceId: z.number().int().positive(), code: z.string() })),
  coverage: z.object({ normalizedEmails: z.number().int().nonnegative(), withoutPreservedSource: z.number().int().nonnegative() }),
});

export const mailExportOpenFormatTool = secureTool({
  definition: {
    name: 'mail_export_open_format',
    description: 'Export verified preserved RFC 5322 originals as EML files, Maildir, or mboxrd. The manifest contains source identities and SHA-256 hashes, never account credentials or message text. Requires export permission and the account export policy. Only preserved originals are exported; normalized-only items and unavailable/corrupt originals are reported in coverage/errors.',
    inputSchema: { type: 'object' as const, properties: {
      accountId: { type: 'integer', minimum: 1, description: 'Authorized source account ID' },
      format: { type: 'string', enum: ['eml', 'maildir', 'mbox'], description: 'Open archive format' },
      outputDir: { type: 'string', description: 'Optional private output directory inside the configured exports directory' },
    }, required: ['accountId', 'format'] },
  },
  handler: async (args: unknown) => {
    const input = Input.parse(args);
    const result = exportOpenArchive(input.accountId, input.format, input.outputDir);
    const output = Output.parse({ directory: result.directory, manifestPath: result.manifestPath, format: result.manifest.format,
      exportedOriginals: result.manifest.coverage.exportedOriginals, errors: result.manifest.errors,
      coverage: { normalizedEmails: result.manifest.coverage.normalizedEmails, withoutPreservedSource: result.manifest.coverage.withoutPreservedSource } });
    return { content: [{ type: 'text' as const, text: JSON.stringify(output, null, 2) }] };
  },
});
