import { getProviderClientForAccount } from '../../connectors/provider-client.js';
import { safeDiagnostic } from '../../security/diagnostics.js';
import { secureTool } from '../../security/tool-policy.js';
/**
 * Mail Sync Tool
 *
 * Trigger email sync for Gmail or Outlook account (initial or delta).
 */

import { z } from 'zod';
import { AccountBackend, EmailProvider } from '../../types/account.js';
import { syncImapAccount } from '../../connectors/imap-sync.js';
import {
  getAccountById,
  updateSyncState,
} from '../../storage/services/account-storage.js';
import { createGmailSync } from '../../connectors/gmail/sync.js';
import { createOutlookSync } from '../../connectors/outlook/sync.js';
import { recordSyncMetrics } from '../../storage/services/sync-metrics.js';

/**
 * Input schema for mail_sync
 */
const MailSyncInputSchema = z.object({
  accountId: z.number().int().positive().describe('Account ID to sync'),
  maxMessages: z
    .number()
    .int()
    .positive()
    .default(1000)
    .describe('Max messages per Gmail/IMAP run or Outlook initial sync (default: 1000)'),
  includeSpamTrash: z.boolean().optional().describe('Gmail archive scope; defaults to true and persists across runs'),
  forceInitial: z
    .boolean()
    .default(false)
    .describe('Force initial sync even if history exists'),
});

/**
 * Output schema for mail_sync
 */
const MailSyncOutputSchema = z.object({
  success: z.boolean(),
  accountId: z.number().int().positive(),
  email: z.string(),
  provider: z.nativeEnum(EmailProvider),
  syncType: z.enum(['initial', 'delta']),
  messagesAdded: z.number().int().nonnegative(),
  messagesDeleted: z.number().int().nonnegative(),
  labelsChanged: z.number().int().nonnegative(),
  newHistoryId: z.string(),
  syncedAt: z.string(),
  message: z.string(),
  caughtUp: z.boolean().optional(),
  phase: z.enum(['backfill', 'reconcile', 'history', 'ready']).optional(),
});

/**
 * Mail sync tool definition and handler
 */
export const mailSyncTool = secureTool({
  definition: {
    name: 'mail_sync',
    description:
      'Sync a registered Gmail, Outlook or IMAP account. Gmail resumes all-mail backfill/history; IMAP resumes INBOX/Sent; caughtUp=false means more runs are required.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        accountId: {
          type: 'number',
          description: 'Account ID to sync',
        },
        maxMessages: {
          type: 'number',
          description: 'Max messages per Gmail/IMAP run or Outlook initial sync (default: 1000)',
          default: 1000,
        },
        includeSpamTrash: { type: 'boolean', description: 'Gmail only: include Spam/Trash (default true); changing scope starts reconciliation' },
        forceInitial: {
          type: 'boolean',
          description: 'Force initial sync even if history exists',
          default: false,
        },
      },
      required: ['accountId'],
    },
  },

  handler: async (args: unknown) => {
    // Validate input
    const input = MailSyncInputSchema.parse(args);

    let syncStartTime = Date.now();

    try {
      // Read metadata; provider credentials are loaded by the shared factory.
      console.error(`Fetching account ${input.accountId}...`);
      const account = getAccountById(input.accountId);

      if (!account) {
        throw new Error(`Account with ID ${input.accountId} not found`);
      }

      if (!account.isActive) {
        throw new Error(`Account ${account.email} is inactive`);
      }

      if (account.backend !== AccountBackend.GMAIL_API && input.includeSpamTrash !== undefined) throw new Error('includeSpamTrash requires the Gmail API backend');
      if (account.backend === AccountBackend.IMAP) {
        if (input.forceInitial) throw new Error('IMAP forceInitial is unavailable; existing folder cursors are preserved');
        const result = await syncImapAccount(account.id, { maxMessages: input.maxMessages });
        return { content: [{ type: 'text' as const, text: JSON.stringify(MailSyncOutputSchema.parse({
          success: true, accountId: account.id, email: account.email, provider: account.provider,
          syncType: account.syncState?.lastSyncAt ? 'delta' : 'initial',
          messagesAdded: result.messagesAdded, messagesDeleted: 0, labelsChanged: 0, newHistoryId: '',
          syncedAt: result.syncedAt, caughtUp: result.caughtUp,
          message: result.caughtUp ? 'IMAP INBOX/Sent scan caught up to observed UIDs' : 'IMAP backfill made bounded progress; more runs required',
        }), null, 2) }] };
      }

      console.error(`Account: ${account.email} (${account.provider})`);

      let result: any;
      let syncType: string;
      syncStartTime = Date.now(); // Update start time after account validation

      if (account.provider === EmailProvider.GMAIL) {
        // Gmail sync flow

        const client = (await getProviderClientForAccount(account.id, 'read')).gmail!;
        const sync = createGmailSync(client, account.id);

        result = await sync.run({ maxMessages: input.maxMessages, forceInitial: input.forceInitial,
          includeSpamTrash: input.includeSpamTrash });
        syncType = result.syncType;
      } else if (account.provider === EmailProvider.OUTLOOK) {
        // Outlook sync flow

        const client = (await getProviderClientForAccount(account.id)).outlook!;
        const sync = createOutlookSync(client, account.id);

        const hasDeltaLink = account.syncState?.deltaToken && !input.forceInitial;
        syncType = hasDeltaLink ? 'delta' : 'initial';

        console.error(`Starting ${syncType} Outlook sync for ${account.email}...`);

        result = hasDeltaLink
          ? await sync.deltaSync(account.syncState!.deltaToken!)
          : await sync.initialSync(input.maxMessages);

        // Update sync state with deltaLink for Outlook
        await updateSyncState({
          accountId: account.id,
          syncState: {
            deltaToken: result.deltaLink,
            lastSyncAt: result.syncedAt,
          },
        });
      } else {
        throw new Error(`Unsupported provider: ${account.provider}`);
      }

      console.error(
        `Sync complete: +${result.messagesAdded} -${result.messagesDeleted || 0} ~${result.labelsChanged || 0} messages`
      );

      console.error('Sync state updated in database');

      // Record sync metrics
      const syncDuration = Date.now() - syncStartTime;
      recordSyncMetrics({
        accountId: account.id,
        provider: account.provider,
        syncType: syncType as 'initial' | 'delta',
        messagesAdded: result.messagesAdded,
        messagesDeleted: result.messagesDeleted || 0,
        labelsChanged: result.labelsChanged || 0,
        durationMs: syncDuration,
        success: true,
        syncedAt: result.syncedAt,
      });

      console.error(`Sync metrics recorded (duration: ${syncDuration}ms)`);

      const output = {
        success: true,
        accountId: account.id,
        email: account.email,
        provider: account.provider,
        syncType,
        messagesAdded: result.messagesAdded,
        messagesDeleted: result.messagesDeleted || 0,
        labelsChanged: result.labelsChanged || 0,
        newHistoryId: result.newHistoryId || result.deltaLink || '',
        syncedAt: result.syncedAt,
        caughtUp: result.caughtUp,
        phase: result.phase,
        message: result.caughtUp === false ? 'Gmail sync made bounded progress; run again to continue' : `Successfully synced ${account.email}. ${syncType === 'initial' ? 'Initial' : 'Delta'} sync: +${result.messagesAdded} -${result.messagesDeleted || 0} ~${result.labelsChanged || 0} messages`,
      };

      // Validate output
      const validated = MailSyncOutputSchema.parse(output);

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

      // Try to record failure metrics if we have account info
      try {
        const account = await getAccountById(input.accountId);
        if (account) {
          const syncDuration = Date.now() - (syncStartTime || Date.now());
          recordSyncMetrics({
            accountId: account.id,
            provider: account.provider,
            syncType: 'delta',
            messagesAdded: 0,
            messagesDeleted: 0,
            labelsChanged: 0,
            durationMs: syncDuration,
            success: false,
            errorMessage,
            syncedAt: new Date().toISOString(),
          });
        }
      } catch (metricsError) {
        console.error('Failed to record failure metrics:', metricsError);
      }

      // Return error response
      const failedAccount = getAccountById(input.accountId);
      const output = {
        success: false,
        accountId: input.accountId,
        email: failedAccount?.email ?? 'unknown',
        provider: failedAccount?.provider ?? EmailProvider.GMAIL,
        syncType: 'initial' as const,
        messagesAdded: 0,
        messagesDeleted: 0,
        labelsChanged: 0,
        newHistoryId: '',
        syncedAt: new Date().toISOString(),
        message: `Sync failed: ${errorMessage}`,
      };

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(MailSyncOutputSchema.parse(output), null, 2),
          },
        ],
      };
    }
  },
});

export type MailSyncInput = z.infer<typeof MailSyncInputSchema>;
export type MailSyncOutput = z.infer<typeof MailSyncOutputSchema>;
