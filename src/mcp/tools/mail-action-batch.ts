import { z } from 'zod';
import { safePublicError } from '../../security/diagnostics.js';
import { secureTool } from '../../security/tool-policy.js';
import { performEmailAction, previewEmailAction, type EmailActionOperation } from '../../connectors/email-actions.js';

const Input = z.object({
  emailIds: z.array(z.number().int().positive()).min(1).max(100),
  op: z.enum(['mark_read', 'archive', 'stage_delete', 'flag', 'move', 'unsubscribe']),
  isRead: z.boolean().optional(), flagged: z.boolean().optional(), destination: z.string().optional(),
  dryRun: z.boolean().default(false),
}).superRefine((value, context) => {
  if (new Set(value.emailIds).size !== value.emailIds.length) context.addIssue({ code: 'custom', path: ['emailIds'], message: 'Duplicate email IDs are not allowed' });
  if (value.op === 'move' && !value.destination) context.addIssue({ code: 'custom', path: ['destination'], message: 'Move requires a destination' });
});

export const mailActionBatchTool = secureTool({
  definition: {
    name: 'mail_action_batch',
    description: 'Apply one reviewable action to up to 100 messages sequentially. Each message gets its own success, safe failure code, and provider receipt, so partial batch outcomes remain visible. dryRun previews each item without local or provider writes.',
    inputSchema: { type: 'object' as const, properties: {
      emailIds: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'integer', minimum: 1 } },
      op: { type: 'string', enum: ['mark_read', 'archive', 'stage_delete', 'flag', 'move', 'unsubscribe'] },
      isRead: { type: 'boolean' }, flagged: { type: 'boolean' }, destination: { type: 'string' }, dryRun: { type: 'boolean', default: false },
    }, required: ['emailIds', 'op'] },
  },
  handler: async (args: unknown) => {
    const input = Input.parse(args);
    const results: Array<{ emailId: number; success: boolean; state?: unknown; receiptId?: number; errorCode?: string }> = [];
    for (const emailId of input.emailIds) {
      try {
        const state = input.dryRun
          ? previewEmailAction(emailId, input.op as EmailActionOperation, input)
          : await performEmailAction(emailId, input.op as EmailActionOperation, input);
        results.push({ emailId, success: true, state, ...(state.receiptId === undefined ? {} : { receiptId: state.receiptId }) });
      } catch (error) {
        const safe = safePublicError(error);
        const receiptId = error instanceof Error && 'receiptId' in error && typeof error.receiptId === 'number' ? error.receiptId : undefined;
        results.push({ emailId, success: false, ...(receiptId === undefined ? {} : { receiptId }), errorCode: 'code' in safe && typeof safe.code === 'string' ? safe.code : 'OPERATION_FAILED' });
      }
    }
    return { content: [{ type: 'text' as const, text: JSON.stringify({ schemaVersion: 1, dryRun: input.dryRun, results }, null, 2) }] };
  },
});
