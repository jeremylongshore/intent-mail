import { safePublicError } from './diagnostics.js';
import { labelMailResult } from './untrusted-content.js';
/** Explicit policy for every public tool; unknown operations are denied. */
import { AccessDeniedError, requireAccess, requireAccount, withAccount, withAccounts, type Capability } from './access.js';
import { resourceAccount, type ResourceKind } from './storage-scope.js';

interface Policy { capabilities: readonly Capability[]; account: boolean }
const read = (...caps: Capability[]): Policy => ({ capabilities: ['read', ...caps], account: true });
export const TOOL_POLICIES: Readonly<Record<string, Policy>> = Object.freeze({
  health_check: { capabilities: ['read'], account: false },
  mail_auth_start: { capabilities: ['manage-accounts'], account: false },
  mail_auth_complete: { capabilities: ['manage-accounts'], account: false },
  mail_list_accounts: { capabilities: ['read'], account: false },
  mail_list_contexts: { capabilities: ['contexts'], account: false },
  mail_parse_query: { capabilities: ['read'], account: false },
  mail_search: read(), mail_get_thread: read(), mail_preview: read(), mail_list_labels: read(),
  mail_list_attachments: read(), mail_get_attachment: read(),
  mail_list_originals: read(), mail_get_original: read(),
  mail_message_group: { capabilities: ['read'], account: false },
  mail_grouping_set: read('write'), mail_grouping_rebuild: read('sync'),
  mail_graph_recovery: read('sync'),
  mail_list_rules: read(), mail_get_audit_log: read(), mail_attachment_stats: read(),
  mail_find_duplicates: read(), mail_list_staged: read(), mail_deletion_log: read(),
  mail_analytics_summary: read(), mail_analytics_query: read(), mail_watch_status: read(),
  mail_list_folders: read(), mail_sync_stats: read(), mail_sync_failures: read(), mail_sync_retry: read('sync'),
  mail_sync_schedule: read(), mail_health: read(), mail_sync_resume: read('sync'),
  mail_sync: read('sync'), mail_watch_start: read('sync'), mail_watch_stop: read('sync'),
  mail_apply_label: read('write'), mail_flag: read('write'), mail_move: read('write'),
  mail_action: read('write'), mail_action_batch: read('write'), mail_action_receipts: read(), mail_stage_delete: read('write'), mail_unstage: read('write'),
  mail_commit_deletions: read('purge'), mail_rollback: read('write'),
  mail_send: read('send'),
  mail_create_rule: read('manage-rules'), mail_delete_rule: read('manage-rules'),
  mail_apply_rule: read('manage-rules', 'write'),
  mail_extract_attachments: read('export'), mail_index_attachment_text: read('sync'), mail_export_parquet: read('export'),
  mail_export_open_format: read('export'), mail_import_open_format: read('sync'),
  mail_summarize: read('ai'), mail_semantic_search: read('ai'),
  mail_triage: read('ai'), mail_daily_digest: read('ai'),
  mail_draft: read('draft', 'ai'), mail_compose_suggest: read('draft', 'ai'),
});
function policyFor(name: string): Policy {
  if (!Object.hasOwn(TOOL_POLICIES, name)) throw new AccessDeniedError();
  return TOOL_POLICIES[name];
}
export function canDiscoverTool(name: string): boolean {
  const grant = requireAccess();
  const policy = policyFor(name);
  return policy.capabilities.every(c => grant.capabilities.includes(c)) && (!policy.account || grant.accountIds.length > 0);
}
const resources: Readonly<Record<string, ResourceKind>> = {
  emailId: 'email', replyToEmailId: 'email', replyToId: 'email', refreshEmailId: 'email', canonicalEmailId: 'email',
  ruleId: 'rule', auditLogId: 'audit',
};

/** Reused by direct handlers and dispatchers; all resource IDs are preflighted. */
export async function authorizeToolCall<T>(name: string, args: unknown, operation: (args: Record<string, unknown>) => Promise<T>): Promise<T> {
  const policy = policyFor(name);
  requireAccess(...policy.capabilities);
  if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) throw new Error('Tool arguments must be an object');
  const input = { ...(args as Record<string, unknown> | undefined) };
  if (Buffer.byteLength(JSON.stringify(input)) > 1_048_576) throw new Error('Tool arguments exceed the request limit');
  if (name === 'mail_get_attachment' && input.saveToFile !== undefined) requireAccess('export');
  if (name === 'mail_draft' && typeof input.context === 'string' && /@(project|client):/.test(input.context)) requireAccess('contexts');
  if (name === 'mail_create_rule' && Array.isArray(input.actions) && input.actions.some(a => a && typeof a === 'object' && a.type === 'forward')) requireAccess('send');

  const run = async () => {
    const result = await operation(input);
    requireAccess(...policy.capabilities);
    return result;
  };
  if (!policy.account) return run();
  if (name === 'mail_export_open_format' && input.accountIds !== undefined) {
    if (input.accountId !== undefined || !Array.isArray(input.accountIds) || input.accountIds.length < 1 || input.accountIds.length > 50 ||
        !input.accountIds.every(id => Number.isSafeInteger(id) && id > 0) || new Set(input.accountIds).size !== input.accountIds.length) throw new AccessDeniedError();
    return withAccounts(input.accountIds as number[], run);
  }
  let selected: number | undefined;
  if (input.accountId !== undefined) {
    if (typeof input.accountId !== 'number') throw new AccessDeniedError();
    selected = requireAccount(input.accountId);
  }
  const include = (account: number) => {
    if (selected !== undefined && selected !== account) throw new AccessDeniedError();
    selected = account;
  };
  for (const [key, kind] of Object.entries(resources)) if (input[key] !== undefined) include(resourceAccount(kind, input[key]));
  if (input.emailIds !== undefined) {
    if (!Array.isArray(input.emailIds) || input.emailIds.length > 1000) throw new AccessDeniedError();
    for (const id of input.emailIds) include(resourceAccount('email', id));
  }
  const accountId = requireAccount(selected);
  input.accountId = accountId;
  return withAccount(accountId, run);
}

interface PublicTool {
  definition: { name: string; inputSchema: { properties?: object; [key: string]: unknown }; [key: string]: unknown };
  handler: (args: unknown) => Promise<unknown>;
}
/** Wrap at declaration time so importing a handler directly cannot bypass policy. */
export function secureTool<T extends PublicTool>(tool: T): T {
  const policy = policyFor(tool.definition.name);
  return {
    ...tool,
    definition: {
      ...tool.definition,
      inputSchema: {
        ...tool.definition.inputSchema,
        properties: { ...tool.definition.inputSchema.properties,
          ...(policy.account ? { accountId: { type: 'integer', minimum: 1, description: 'Authorized account ID; required when account selection is ambiguous.' } } : {}),
        },
      },
    },
    handler: (args: unknown) => authorizeToolCall(tool.definition.name, args, tool.handler)
      .then(result => labelMailResult(tool.definition.name, result)).catch((error: unknown) => { throw safePublicError(error); }),
  } as T;
}
