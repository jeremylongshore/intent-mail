/**
 * Pure API router for the local web dashboard.
 *
 * Every route calls the SAME functions as the MCP tools (buildDailyDigest, the
 * mail_action / mail_draft / mail_send handlers, listAccounts), so the web app
 * and the MCP surface can never diverge. A local HTTP API is REQUIRED because
 * better-sqlite3 is native (cannot run in the browser) and AI provider
 * credentials must never ship to the client.
 *
 * `route()` is pure-ish (no socket handling) so it is unit-testable; the http
 * wrapper in api-server.ts just adapts Node's req/res to it.
 */

import { z } from 'zod';
import { requireAccess } from '../../security/access.js';
import { MAIL_CONTENT_TRUST } from '../../security/untrusted-content.js';
import { authorizeToolCall } from '../../security/tool-policy.js';
import { buildDailyDigest } from '../../ai/daily-digest.js';
import { mailActionTool } from '../../mcp/tools/mail-action.js';
import { mailDraftTool } from '../../mcp/tools/mail-draft.js';
import { mailSendTool } from '../../mcp/tools/mail-send.js';
import { mailListContextsTool } from '../../mcp/tools/mail-list-contexts.js';
import { mailSearchTool } from '../../mcp/tools/mail-search.js';
import { mailPreviewTool } from '../../mcp/tools/mail-preview.js';
import { listAccounts } from '../../storage/services/account-storage.js';
import { listArchiveFolders } from '../../storage/services/folder-storage.js';

export interface ApiRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  body?: unknown;
}

export interface ApiResponse {
  status: number;
  body: unknown;
}

/** Unwrap an MCP tool result ({content:[{text}]}) into its JSON payload. */
function unwrapTool(result: { content: Array<{ text: string }> }): unknown {
  return JSON.parse(result.content[0].text);
}

function num(v: string | undefined, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (v === undefined) return undefined;
  return z.coerce.number().int().positive().max(max).parse(v);
}

/**
 * Dispatch a request to the matching engine function. Throwing handlers are
 * translated to 400/500 by the caller.
 */
export async function route(req: ApiRequest): Promise<ApiResponse> {
  requireAccess();
  const { method, path } = req;

  // Health
  if (method === 'GET' && path === '/api/health') {
    return authorizeToolCall('health_check', {}, async () => ({ status: 200, body: { ok: true, service: 'intentmail-web-api', capabilities: requireAccess('read').capabilities } }));
  }

  // Accounts
  if (method === 'GET' && path === '/api/accounts') {
    return authorizeToolCall('mail_list_accounts', {}, async () => ({ status: 200, body: { accounts: listAccounts() } }));
  }

  if (method === 'GET' && path === '/api/folders') {
    return authorizeToolCall('mail_search', { accountId: num(req.query.accountId) }, async args => ({
      status: 200, body: { folders: listArchiveFolders(args.accountId as number) },
    }));
  }

  // Daily digest — the read surface for the daily-review.
  if (method === 'GET' && path === '/api/preview') {
    return authorizeToolCall('mail_preview', { emailId: num(req.query.emailId), accountId: num(req.query.accountId) },
      async args => ({ status: 200, body: unwrapTool(await mailPreviewTool.handler(args)) }));
  }

  if (method === 'GET' && path === '/api/messages') {
    const { query, cursor, from, to, cc, bcc, folder, subject, dateFrom, dateTo, threadId } = req.query;
    const list = (key: string): string[] | undefined => req.query[key] === undefined ? undefined : req.query[key].split(',');
    const hasAttachments = req.query.hasAttachments === undefined ? undefined : z.enum(['true', 'false']).parse(req.query.hasAttachments) === 'true';
    return authorizeToolCall('mail_search', Object.fromEntries(Object.entries({ accountId: num(req.query.accountId), query,
      cursor, from, to, cc, bcc, folder, subject, dateFrom, dateTo, threadId, hasAttachments,
      flags: list('flags'), excludeFlags: list('excludeFlags'), labels: list('labels'), excludeLabels: list('excludeLabels'),
      limit: num(req.query.limit, 100) }).filter(([, value]) => value !== undefined)),
      async args => ({ status: 200, body: unwrapTool(await mailSearchTool.handler(args)) }));
  }

  if (method === 'GET' && path === '/api/digest') {
    return authorizeToolCall('mail_daily_digest', { accountId: num(req.query.accountId) }, async (args) => {
      const digest = await buildDailyDigest({
        accountId: args.accountId as number,
        limit: num(req.query.limit, 200),
        unreadOnly: req.query.unreadOnly === 'true',
        sinceHours: num(req.query.sinceHours, 8760),
        useCache: req.query.useCache !== 'false',
      });
      return { status: 200, body: { ...digest, contentTrust: MAIL_CONTENT_TRUST } };
    });
  }

  // Available context handles (for @-mention autocomplete).
  if (method === 'GET' && path === '/api/contexts') {
    return authorizeToolCall('mail_list_contexts', {}, async (args) => ({ status: 200, body: unwrapTool(await mailListContextsTool.handler(args)) }));
  }

  // Write action — same handler as mail_action.
  if (method === 'POST' && path === '/api/action') {
    return authorizeToolCall('mail_action', req.body, async (args) => ({ status: 200, body: unwrapTool(await mailActionTool.handler(args)) }));
  }

  // Draft (never auto-sends) — same handler as mail_draft.
  if (method === 'POST' && path === '/api/draft') {
    return authorizeToolCall('mail_draft', req.body, async (args) => ({ status: 200, body: unwrapTool(await mailDraftTool.handler(args)) }));
  }

  // Send — same handler as mail_send.
  if (method === 'POST' && path === '/api/send') {
    return authorizeToolCall('mail_send', req.body, async (args) => ({ status: 200, body: unwrapTool(await mailSendTool.handler(args)) }));
  }

  return { status: 404, body: { error: 'Route not found' } };
}
