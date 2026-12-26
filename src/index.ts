#!/usr/bin/env node
import { safeDiagnostic } from './security/diagnostics.js';

/**
 * IntentMail MCP Server
 *
 * Provides MCP tools for programmatic email access with Gmail/Outlook connectors.
 * Features: search, thread operations, labels, rules-as-code automation.
 */

import { fileURLToPath } from 'url';
import { realpathSync } from 'fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { SERVER_NAME, SERVER_VERSION } from './config.js';
import { allTools } from './mcp/registry.js';
import { createCallTracer } from './mcp/trace.js';
import { canDiscoverTool } from './security/tool-policy.js';
import { withAccessToken, requireAccess } from './security/access.js';
import { readAccessTokenFile } from './security/credential-file.js';
import { shutdownConsentListeners } from './connectors/oauth-session.js';
import { initDatabase, closeDatabase } from './storage/database.js';
import { runMigrations } from './storage/migrations.js';
import { initSyncMetricsTable } from './storage/services/sync-metrics.js';
import { initAttachmentCache } from './storage/services/attachment-cache.js';

export async function startServer(): Promise<void> {
  // Initialize database and run migrations
  console.error('Initializing database...');
  await initDatabase();
  runMigrations();
  initSyncMetricsTable();
  await initAttachmentCache();
  console.error('Database ready');
  await withAccessToken(readAccessTokenFile(), () => requireAccess(), 'mcp');

  // Create MCP server instance
  const server = new Server(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  // Register tool list handler
  server.setRequestHandler(ListToolsRequestSchema, async () => withAccessToken(readAccessTokenFile(), () => ({
    tools: allTools.filter(tool => canDiscoverTool(tool.definition.name)).map(tool => tool.definition),
  }), 'mcp'));

  // Register tool call handler
  const trace = createCallTracer();
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    const tool = allTools.find((t) => t.definition.name === name);
    if (tool) {
      return await trace(name, args, server.getClientVersion()?.name,
        async () => withAccessToken(readAccessTokenFile(), () => tool.handler(args), 'mcp'));
    }

    throw new Error('Unknown tool');
  });

  // Start server with stdio transport
  const transport = new StdioServerTransport();
  await server.connect(transport);

  console.error(`${SERVER_NAME} v${SERVER_VERSION} started successfully`);
  console.error('Listening on stdio...');
}

/**
 * Bootstrap the MCP server: register signal handlers and start on stdio.
 *
 * Kept separate from {@link startServer} so the side effects (process signal
 * handlers, stdio transport) only happen when the server is actually run as an
 * entry point — never as a side effect of importing this module.
 */
export function runServer(): void {
  // Graceful shutdown handler
  process.on('SIGINT', () => {
    console.error('Shutting down gracefully...');
    shutdownConsentListeners(); closeDatabase();
    process.exit(0);
  });

  process.on('SIGTERM', () => {
    console.error('Shutting down gracefully...');
    shutdownConsentListeners(); closeDatabase();
    process.exit(0);
  });

  // Run server
  startServer().catch((error) => {
    console.error('Server error:', safeDiagnostic(error));
    shutdownConsentListeners(); closeDatabase();
    process.exit(1);
  });
}

/**
 * Run automatically only when this module is the process entry point
 * (e.g. `node dist/index.js`). Importing the package must NOT start the
 * server or touch the database — that is a library/CLI anti-pattern.
 */
function isEntryModule(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (isEntryModule()) {
  runServer();
}
