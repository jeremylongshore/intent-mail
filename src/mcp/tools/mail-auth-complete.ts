import { z } from 'zod';
import { secureTool } from '../../security/tool-policy.js';
import { getConsentSession } from '../../connectors/oauth-session.js';
const Input = z.object({ sessionId: z.string().regex(/^[a-f0-9]{32}$/) }).strict();
export const mailAuthCompleteTool = secureTool({
  definition: { name: 'mail_auth_complete', description: 'Check a consent session started by this credential. Codes and PKCE verifiers stay server-side; do not paste them into the agent.',
    inputSchema: { type: 'object' as const, additionalProperties: false, properties: { sessionId: { type: 'string', description: 'Session ID from mail_auth_start' } }, required: ['sessionId'] },
  },
  handler: async (args: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(getConsentSession(Input.parse(args).sessionId)) }] }),
});
