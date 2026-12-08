import { secureTool } from '../../security/tool-policy.js';
import { beginConsent, BeginConsentSchema } from '../../connectors/oauth-session.js';
/** Browser consent runs on the user's laptop through an SSH-forwarded loopback port. */
export const mailAuthStartTool = secureTool({
  definition: { name: 'mail_auth_start', description: 'Start read-only Gmail/Outlook consent. Return a browser URL; forward the callback port over SSH when remote. No server browser is needed. Use mail_auth_complete to poll the session.',
    inputSchema: { type: 'object' as const, additionalProperties: false, properties: {
      provider: { type: 'string', enum: ['gmail', 'outlook'], default: 'gmail' },
      profile: { type: 'string', enum: ['archive', 'write', 'send', 'full'], default: 'archive', description: 'Explicit provider consent profile; existing application grants are unchanged.' },
      accountId: { type: 'integer', minimum: 1, description: 'Existing authorized account to renew; identity must match.' },
      port: { type: 'integer', minimum: 1, maximum: 65535, default: 3000 }, displayName: { type: 'string', maxLength: 120 },
    } },
  },
  handler: async (args: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(await beginConsent(BeginConsentSchema.parse(args))) }] }),
});
