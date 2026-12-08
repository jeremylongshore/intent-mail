import { z } from 'zod';
import { secureTool } from '../../security/tool-policy.js';
import { getProviderClientForAccount } from '../../connectors/provider-client.js';
import { recoverGraphCollision, readGraphRecovery } from '../../connectors/outlook/recovery.js';
const input = z.union([z.object({ accountId: z.number().int().positive(), emailIds: z.array(z.number().int().positive()).min(2).max(100),
  canonicalEmailId: z.number().int().positive(), expectedPlanHash: z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict(),
z.object({ accountId: z.number().int().positive(), inspectPlanHash: z.string().regex(/^[0-9a-f]{64}$/) }).strict()]);
export const mailGraphRecoveryTool = secureTool({
  definition: { name: 'mail_graph_recovery', description: 'Preview a legacy Outlook identity collision using read-only Graph ID translation. Select all known copies and the canonical local email. Apply only by repeating the selection with the returned expectedPlanHash. Retains historical rows, originals, attachments and caches; blocks provider requests through historical IDs. Requires read and sync. Does not advance migration or change the mailbox.',
    inputSchema: { type: 'object' as const, properties: { emailIds: { type: 'array', minItems: 2, maxItems: 100, items: { type: 'integer', minimum: 1 } },
      canonicalEmailId: { type: 'integer', minimum: 1 }, expectedPlanHash: { type: 'string', pattern: '^[0-9a-f]{64}$' },
      inspectPlanHash: { type: 'string', pattern: '^[0-9a-f]{64}$', description: 'Read a previously applied recovery event locally; omit all selection/apply fields.' } },
    oneOf: [{ required: ['emailIds', 'canonicalEmailId'] }, { required: ['inspectPlanHash'] }], additionalProperties: false } },
  handler: async (args: unknown) => { const value = input.parse(args);
    const result = 'inspectPlanHash' in value ? readGraphRecovery(value.accountId, value.inspectPlanHash) : await recoverGraphCollision(value.accountId, value,
      async () => (await getProviderClientForAccount(value.accountId)).outlook!, value.expectedPlanHash);
  return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] }; },
});
