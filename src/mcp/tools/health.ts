import { secureTool } from '../../security/tool-policy.js';
/**
 * Health Check Tool
 *
 * Simple tool to verify the MCP server is running and responsive.
 */

import { z } from 'zod';
import { SERVER_NAME, SERVER_VERSION } from '../../config.js';
import { isDatabaseOpen } from '../../storage/database.js';

// Input schema (no inputs required for health check)
const HealthInputSchema = z.object({});

// Output schema
const HealthOutputSchema = z.object({
  status: z.enum(['responsive', 'storage-unavailable']),
  scope: z.literal('server-liveness'),
  server: z.string(),
  version: z.string(),
  timestamp: z.string(),
  capabilities: z.object({
    storage: z.boolean(),
    gmail_connector: z.boolean(),
    outlook_connector: z.boolean(),
    rules_engine: z.boolean(),
  }),
});

export const healthTool = secureTool({
  definition: {
    name: 'health_check',
    description: 'Check server liveness and storage connection; use mail_health for account coverage and recovery readiness',
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },

  handler: async (args: unknown) => {
    // Validate input (empty object expected)
    HealthInputSchema.parse(args);

    // Build health response
    const health = {
      status: isDatabaseOpen() ? 'responsive' as const : 'storage-unavailable' as const,
      scope: 'server-liveness' as const,
      server: SERVER_NAME,
      version: SERVER_VERSION,
      timestamp: new Date().toISOString(),
      capabilities: {
        storage: isDatabaseOpen(),
        gmail_connector: true,
        outlook_connector: true,
        rules_engine: true,
      },
    };

    // Validate output
    const validated = HealthOutputSchema.parse(health);

    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(validated, null, 2),
        },
      ],
    };
  },
});

export type HealthInput = z.infer<typeof HealthInputSchema>;
export type HealthOutput = z.infer<typeof HealthOutputSchema>;
