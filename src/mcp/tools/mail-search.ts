import { z } from 'zod';
import { secureTool } from '../../security/tool-policy.js';
import { closestMatches } from '../../search/closest-matches.js';
import { ArchiveSearchInputSchema, searchArchivePage, type ArchiveSearchPage } from '../../search/archive-search.js';

/** The legacy syntax flag is accepted, but all surfaces now share one grammar. */
const MailSearchInputSchema = ArchiveSearchInputSchema.extend({ useGmailSyntax: z.boolean().optional() });
const inputSchema: { type: 'object'; properties?: object; [key: string]: unknown } = { ...z.toJSONSchema(MailSearchInputSchema), type: 'object' };
export const mailSearchTool = secureTool({
  definition: {
    name: 'mail_search',
    description: `Search the authorized local archive with a shared Boolean query and exact address/folder filters.
Every word must match, so use one to three distinctive words. To find mail by a description, use mail_semantic_search first.
from:, to:, cc: and bcc: need a full email address. Results are newest first.
If nothing matches, closestMatches lists up to ten looser matches, best first; they do not satisfy the exact query.
NOT or minus binds before AND (including whitespace), which binds before OR. Parentheses override precedence.
Operators: from:, to:, cc:, bcc:, subject:, label:, folder:/in:, filename:, has:attachment,
is:read/unread/starred/important, larger:, smaller:, before:, after:, older_than:, newer_than:.
Quoted strings are FTS phrases, not executable FTS syntax. Dates use UTC unless an ISO timestamp supplies a timezone.
Results include immutable local references, observed source membership and freshness. No provider request occurs.
For stable pagination, pass nextCursor as cursor with the same account and no filters. The cursor pins page size,
order and membership for ten minutes. Removed messages remain identifiable tombstones. Start a new query for fresh results.
useGmailSyntax is accepted for compatibility and no longer changes semantics; structured filters always apply.`,
    inputSchema,
  },
  handler: async (args: unknown) => {
    const { useGmailSyntax, ...input } = MailSearchInputSchema.parse(args);
    const result = searchArchivePage(input);
    return { content: [{ type: 'text' as const, text: JSON.stringify({ ...result, closestMatches: result.total === 0 ? closestMatches(input) : undefined, usedGmailSyntax: !!useGmailSyntax }) }] };
  },
});
export type MailSearchInput = z.input<typeof MailSearchInputSchema>;
export type MailSearchOutput = ArchiveSearchPage & { closestMatches?: ReturnType<typeof closestMatches> };
