import { secureTool } from '../../security/tool-policy.js';
/**
 * Mail Daily Digest Tool
 *
 * One call that returns the full structured daily-review payload: a stats
 * header, priority-ranked category groups, and per-email triage (priority,
 * why, action, deadline, summary, citations, suggested action, available
 * actions). Backed by the shared buildDailyDigest engine so the MCP surface,
 * the live artifact, and the web app stay in lockstep.
 */

import { z } from 'zod';
import { buildDailyDigest } from '../../ai/daily-digest.js';

const MailDailyDigestInputSchema = z.object({
  accountId: z.number().int().positive().optional().describe('Account to digest (default: all accounts)'),
  limit: z.number().int().positive().max(200).default(50).describe('Max emails/threads to include (default 50)'),
  unreadOnly: z.boolean().default(false).describe('Only include unread mail'),
  sinceHours: z.number().int().positive().optional().describe('Only mail received in the last N hours'),
  useCache: z.boolean().default(true).describe('Reuse cached AI results for unchanged emails (fast re-open)'),
});

export const mailDailyDigestTool = secureTool({
  definition: {
    name: 'mail_daily_digest',
    description:
      'Build the daily email digest: a stats header (new / need-response / high-priority), priority-ranked category groups, and per-email triage (priority P1–P4, why, action, urgency signals, deadline, summary, and citations). Each citation maps an AI-authored claim to local message references with emailId, accountId, providerMessageId, subject, and date; resolve sources through normal account-authorized mail tools. Long threads are collapsed with a thread-size badge. Follow-ups are suggestions only and are never sent automatically.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        accountId: { type: 'number', description: 'Account to digest (default: all accounts)' },
        limit: { type: 'number', description: 'Max emails/threads to include (default 50)', default: 50 },
        unreadOnly: { type: 'boolean', description: 'Only include unread mail', default: false },
        sinceHours: { type: 'number', description: 'Only mail received in the last N hours' },
        useCache: {
          type: 'boolean',
          description: 'Reuse cached AI results for unchanged emails (fast re-open)',
          default: true,
        },
      },
      required: [],
    },
  },

  handler: async (args: unknown) => {
    const input = MailDailyDigestInputSchema.parse(args);

    const digest = await buildDailyDigest({
      accountId: input.accountId,
      limit: input.limit,
      unreadOnly: input.unreadOnly,
      sinceHours: input.sinceHours,
      useCache: input.useCache,
    });

    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(digest, null, 2),
        },
      ],
    };
  },
});

export type MailDailyDigestInput = z.infer<typeof MailDailyDigestInputSchema>;
