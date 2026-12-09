import { z } from 'zod';
import { secureTool } from '../../security/tool-policy.js';
import { requireAccount } from '../../security/access.js';
import { diagnosticError } from '../../security/diagnostics.js';
import { previewArchivePurge, beginArchivePurge, resumeArchivePurge, readArchivePurge, listArchivePurges } from '../../storage/services/archive-purge.js';

const inputSchema = z.object({
  accountId: z.number().int().positive(),
  phase: z.enum(['preview', 'commit', 'resume', 'status', 'list']).default('preview'),
  afterId: z.string().regex(/^[a-f0-9]{32}$/).optional(),
  state: z.enum(['preview', 'purging', 'complete']).optional(),
  emailIds: z.array(z.number().int().positive()).max(100).optional(),
  sourceIds: z.array(z.number().int().positive()).max(100).optional(),
  planId: z.string().regex(/^[a-f0-9]{32}$/).optional(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  limit: z.number().int().min(1).max(500).default(100),
  deleteFromProvider: z.boolean().default(false),
}).strict();

export const mailCommitDeletionsTool = secureTool({
  definition: {
    name: 'mail_commit_deletions',
    description: `Preview and explicitly confirm recoverable local archive purge. Requires read and purge capabilities.
Preview explicit emailIds or unbound sourceIds, review all affected IDs and retained copies, then commit with the returned planId and fingerprint.
List interrupted plans after a restart, and resume a confirmed plan until state is complete. Provider mail is unchanged; selected source identities are suppressed from future local sync.
Backups and exports may retain copies indefinitely. Ordinary write authority and the old confirm boolean cannot authorize purge.`,
    inputSchema: { type: 'object' as const, properties: {
      phase: { type: 'string', enum: ['preview', 'commit', 'resume', 'status', 'list'], default: 'preview' },
      state: { type: 'string', enum: ['preview', 'purging', 'complete'], description: 'List filter; defaults to interrupted purging jobs' },
      afterId: { type: 'string', description: 'Continue list after this plan ID' },
      emailIds: { type: 'array', items: { type: 'integer', minimum: 1 }, maxItems: 100 },
      sourceIds: { type: 'array', items: { type: 'integer', minimum: 1 }, maxItems: 100 },
      planId: { type: 'string', description: 'Opaque plan ID from preview' },
      fingerprint: { type: 'string', description: 'Exact preview fingerprint required to begin deletion' },
      limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
      deleteFromProvider: { type: 'boolean', default: false, description: 'Must be false; provider deletion is unsupported and rejected' },
    }, additionalProperties: false },
  },
  handler: async (args: unknown) => {
    const input = inputSchema.parse(args); const account = requireAccount();
    if (input.deleteFromProvider) throw diagnosticError('PURGE_PROVIDER_UNSUPPORTED');
    if (input.phase !== 'preview' && (input.emailIds || input.sourceIds)) throw diagnosticError('PURGE_INVALID_REQUEST');
    let result;
    if (input.phase === 'preview') result = previewArchivePurge(account, { emailIds: input.emailIds, sourceIds: input.sourceIds });
    else if (input.phase === 'list') result = listArchivePurges(account, { afterId: input.afterId, state: input.state, limit: input.limit });
    else {
      if (!input.planId) throw diagnosticError('PURGE_INVALID_REQUEST');
      if (input.phase === 'status') result = readArchivePurge(account, input.planId);
      else {
        if (input.phase === 'commit') {
          if (!input.fingerprint) throw diagnosticError('PURGE_INVALID_REQUEST');
          await beginArchivePurge(account, input.planId, input.fingerprint);
        }
        result = await resumeArchivePurge(account, input.planId, input.limit);
      }
    }
    return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
  },
});
export type MailCommitDeletionsInput = z.input<typeof inputSchema>;
export type MailCommitDeletionsOutput = ReturnType<typeof readArchivePurge> | ReturnType<typeof listArchivePurges>;
