import { createHash } from 'node:crypto';
import { diagnosticError, safeDiagnostic } from '../../security/diagnostics.js';
import { secureTool } from '../../security/tool-policy.js';
/**
 * Mail Apply Rule Tool
 *
 * Apply automation rules to emails with dry-run support.
 */

import { z } from 'zod';
import { EmailProvider } from '../../types/account.js';
import { getAccountById } from '../../storage/services/account-storage.js';
import { getRuleById, getRulesByAccountId } from '../../storage/services/rule-storage.js';
import { getEmailById, searchEmails } from '../../storage/services/email-storage.js';
import { getDatabase } from '../../storage/database.js';
import { evaluateConditions, executeLocalRule } from '../../rules/engine.js';
import { type RuleExecutionResult, RuleExecutionResultSchema } from '../../types/rule.js';

/**
 * Input schema for mail_apply_rule
 */
const allowedLocalActions = new Set(['add_label', 'remove_label', 'mark_read', 'mark_unread', 'archive']);

const MailApplyRuleInputSchema = z.object({
  ruleId: z.number().int().positive().optional().describe('Specific rule ID to apply'),
  accountId: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Account ID (applies all rules if ruleId not specified)'),
  emailId: z.number().int().positive().optional().describe('Specific email ID to apply rule to'),
  query: z
    .string()
    .optional()
    .describe('Search query to find emails (if emailId not specified)'),
  limit: z
    .number()
    .int()
    .positive()
    .max(100)
    .default(100)
    .describe('Max emails to process (default: 100)'),
  previewId: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  dryRun: z
    .boolean()
    .default(true)
    .describe('Dry run mode - preview changes without applying (default: true)'),
});

/**
 * Output schema for mail_apply_rule
 */
const MailApplyRuleOutputSchema = z.object({
  success: z.boolean(),
  accountId: z.number().int().positive().optional(),
  email: z.string().optional(),
  provider: z.nativeEnum(EmailProvider).optional(),
  dryRun: z.boolean(),
  previewId: z.string().optional(),
  results: z.array(RuleExecutionResultSchema),
  totalEmailsProcessed: z.number().int().nonnegative(),
  totalRulesMatched: z.number().int().nonnegative(),
  totalActionsApplied: z.number().int().nonnegative(),
  message: z.string(),
});

/**
 * Mail apply rule tool definition and handler
 */
export const mailApplyRuleTool = secureTool({
  definition: {
    name: 'mail_apply_rule',
    description:
      'Apply email automation rules with dry-run support. ' +
      'Can apply a specific rule to specific email(s), or apply all rules for an account. ' +
      'Preview first, then pass the returned previewId with dryRun=false to apply local actions.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        ruleId: {
          type: 'number',
          description: 'Specific rule ID to apply (optional)',
        },
        accountId: {
          type: 'number',
          description: 'Account ID (applies all rules if ruleId not specified)',
        },
        emailId: {
          type: 'number',
          description: 'Specific email ID to apply rule to (optional)',
        },
        query: {
          type: 'string',
          description: 'Search query to find emails (if emailId not specified)',
        },
        limit: {
          type: 'number',
          maximum: 100, description: 'Max emails to process (1–100)',
          default: 100,
        },
        previewId: { type: 'string', description: 'Exact ID returned by the reviewed preview; required to apply' },
        dryRun: {
          type: 'boolean',
          description: 'Dry run mode - preview changes without applying (default: true)',
          default: true,
        },
      },
    },
  },

  handler: async (args: unknown) => {
    // Validate input
    const input = MailApplyRuleInputSchema.parse(args);

    try {
      const db = getDatabase();
      const batch = db.transaction(() => {
        let account = null;
        let rules: ReturnType<typeof getRulesByAccountId>;

        // Get account if specified
        if (input.accountId) {
          console.error(`Fetching account ${input.accountId}...`);
          account = getAccountById(input.accountId);

          if (!account) {
            throw new Error(`Account with ID ${input.accountId} not found`);
          }
        }

        // Get rule(s)
        if (input.ruleId) {
          console.error(`Fetching rule ${input.ruleId}...`);
          const rule = getRuleById(input.ruleId);

          if (!rule) {
            throw new Error(`Rule with ID ${input.ruleId} not found`);
          }

          if (!rule.isActive) {
            throw new Error(`Rule "${rule.name}" is not active`);
          }

          rules = [rule];

          // Set account from rule if not specified
          if (!account) {
            account = getAccountById(rule.accountId);
          }
        } else if (input.accountId) {
          console.error(`Fetching rules for account ${input.accountId}...`);
          rules = getRulesByAccountId(input.accountId, true); // activeOnly=true

          if (rules.length === 0) {
            throw new Error(`No active rules found for account ${input.accountId}`);
          }
        } else {
          throw new Error('Either ruleId or accountId must be specified');
        }

        if (!account || rules.some(rule => rule.accountId !== account?.id)) {
          throw diagnosticError('ACCESS_DENIED');
        }

        console.error(
          `${input.dryRun ? '[DRY RUN] ' : ''}Applying ${rules.length} rule(s)...`
        );

        // Get email(s) to process
        let emails: ReturnType<typeof searchEmails>['items'];

        if (input.emailId) {
          console.error(`Fetching email ${input.emailId}...`);
          const email = getEmailById(input.emailId);

          if (!email) {
            throw new Error(`Email with ID ${input.emailId} not found`);
          }

          emails = [email];
        } else {
          // Search for emails
          console.error('Searching for emails...');
          const searchResult = searchEmails({
            accountId: account.id,
            query: input.query,
            limit: input.limit,
            offset: 0,
          });

          emails = searchResult.items;

          if (emails.length === 0) {
            throw new Error('No emails found matching search criteria');
          }
        }

        console.error(`Processing ${emails.length} email(s)...`);

        if (rules.length * emails.length > 1000) throw diagnosticError('RULE_BATCH_TOO_LARGE');

        // Freeze matching decisions and action order before attempting the first change.
        const projected: RuleExecutionResult[] = [];
        const now = new Date().toISOString();
        for (const email of emails) {
          for (const rule of rules) {
            if (rule.accountId !== email.accountId) throw diagnosticError('ACCESS_DENIED');
            const matched = evaluateConditions(email, rule.conditions);
            projected.push({ ruleId: rule.id!, ruleName: rule.name, emailId: email.id!, matched, dryRun: true,
              executedAt: now, actionsApplied: matched ? rule.actions.map(action =>
                action.type + (action.value ? ' (' + action.value + ')' : '')) : [] });
          }
        }
        const previewId = createHash('sha256').update(JSON.stringify({
          format: 1, accountId: account.id, rules,
          targets: emails.map(email => [email.id, email.providerMessageId, email.flags, email.labels]),
          matches: projected.map(row => [row.emailId, row.ruleId, row.matched]),
        })).digest('hex');
        let allResults = projected;
        if (!input.dryRun) {
          if (input.previewId && db.prepare('SELECT 1 FROM completed_rule_batches WHERE preview_id=? AND account_id=?').get(input.previewId, account.id)) {
            throw diagnosticError('RULE_BATCH_ALREADY_APPLIED');
          }
          if (input.previewId !== previewId) throw diagnosticError('RULE_PREVIEW_REQUIRED');
          if (rules.some(rule => rule.actions.some(action => !allowedLocalActions.has(action.type)))) {
            throw diagnosticError('RULE_ACTION_RESTRICTED');
          }
          allResults = [];
          for (const email of emails) {
            for (const rule of rules) {
              const row = executeLocalRule(rule, email, false);
              if (row.error) throw diagnosticError('RULE_BATCH_ROLLED_BACK');
              allResults.push(row);
            }
          }
          db.prepare('INSERT INTO completed_rule_batches(preview_id,account_id,completed_at) VALUES(?,?,?)').run(previewId,account.id,Date.now());
        }

        // Calculate statistics
        const totalRulesMatched = allResults.filter((r) => r.matched).length;
        const totalActionsApplied = allResults.reduce(
          (sum, r) => sum + r.actionsApplied.length,
          0
        );

        console.error(
          `${input.dryRun ? '[DRY RUN] ' : ''}Processed ${emails.length} email(s), ` +
            `${totalRulesMatched} rule(s) matched, ${totalActionsApplied} action(s) applied`
        );

        const output = {
          success: allResults.every(row => !row.error),
          previewId,
          accountId: account.id,
          email: account.email,
          provider: account.provider,
          dryRun: input.dryRun,
          results: allResults,
          totalEmailsProcessed: emails.length,
          totalRulesMatched,
          totalActionsApplied,
          message:
            `${input.dryRun ? '[DRY RUN] ' : ''}Processed ${emails.length} email(s), ` +
            `${totalRulesMatched} rule(s) matched, ${totalActionsApplied} action(s) ${input.dryRun ? 'would be' : 'were'} applied`,
        };

        // Validate output
        return MailApplyRuleOutputSchema.parse(output);

      });
      const validated = input.dryRun ? batch() : batch.immediate();
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(validated, null, 2),
          },
        ],
      };
    } catch (error) {
      const errorMessage =
        safeDiagnostic(error);

      console.error(`Apply rule failed: ${errorMessage}`);

      // Return error response
      const output = {
        success: false,
        accountId: input.accountId,
        dryRun: input.dryRun,
        results: [],
        totalEmailsProcessed: 0,
        totalRulesMatched: 0,
        totalActionsApplied: 0,
        message: `Apply rule failed: ${errorMessage}`,
      };

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(MailApplyRuleOutputSchema.parse(output), null, 2),
          },
        ],
      };
    }
  },
});

export type MailApplyRuleInput = z.infer<typeof MailApplyRuleInputSchema>;
export type MailApplyRuleOutput = z.infer<typeof MailApplyRuleOutputSchema>;
