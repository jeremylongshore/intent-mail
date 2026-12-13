import { healthTool } from './tools/health.js';
import { mailSearchTool } from './tools/mail-search.js';
import { mailGetThreadTool } from './tools/mail-get-thread.js';
import { mailApplyLabelTool } from './tools/mail-apply-label.js';
import { mailListLabelsTool } from './tools/mail-list-labels.js';
import { mailListAccountsTool } from './tools/mail-list-accounts.js';
import { mailAuthStartTool } from './tools/mail-auth-start.js';
import { mailAuthCompleteTool } from './tools/mail-auth-complete.js';
import { mailSyncTool } from './tools/mail-sync.js';
import { mailSyncStatsTool } from './tools/mail-sync-stats.js';
import { mailHealthTool } from './tools/mail-health.js';
import { mailPreviewTool } from './tools/mail-preview.js';
import { mailSyncFailuresTool } from './tools/mail-sync-failures.js';
import { mailSyncRetryTool } from './tools/mail-sync-retry.js';
import { mailSyncScheduleTool } from './tools/mail-sync-schedule.js';
import { mailSyncResumeTool } from './tools/mail-sync-resume.js';
import { mailListOriginalsTool } from './tools/mail-list-originals.js';
import { mailGetOriginalTool } from './tools/mail-get-original.js';
import { mailMessageGroupTool } from './tools/mail-message-group.js';
import { mailGroupingSetTool } from './tools/mail-grouping-set.js';
import { mailGroupingRebuildTool } from './tools/mail-grouping-rebuild.js';
import { mailGraphRecoveryTool } from './tools/mail-graph-recovery.js';
import { mailSendTool } from './tools/mail-send.js';
import { mailListAttachmentsTool } from './tools/mail-list-attachments.js';
import { mailGetAttachmentTool } from './tools/mail-get-attachment.js';
import { mailListRulesTool } from './tools/mail-list-rules.js';
import { mailCreateRuleTool } from './tools/mail-create-rule.js';
import { mailDeleteRuleTool } from './tools/mail-delete-rule.js';
import { mailApplyRuleTool } from './tools/mail-apply-rule.js';
import { mailGetAuditLogTool } from './tools/mail-get-audit-log.js';
import { mailRollbackTool } from './tools/mail-rollback.js';
import { mailSummarizeTool } from './tools/mail-summarize.js';
import { mailDraftTool } from './tools/mail-draft.js';
import { mailSemanticSearchTool } from './tools/mail-semantic-search.js';
import { mailTriageTool } from './tools/mail-triage.js';
import { mailComposeSuggestTool } from './tools/mail-compose-suggest.js';
import { mailParseQueryTool } from './tools/mail-parse-query.js';
import { mailExtractAttachmentsTool } from './tools/mail-extract-attachments.js';
import { mailIndexAttachmentTextTool } from './tools/mail-index-attachment-text.js';
import { mailAttachmentStatsTool } from './tools/mail-attachment-stats.js';
import { mailFindDuplicatesTool } from './tools/mail-find-duplicates.js';
import { mailStageDeleteTool } from './tools/mail-stage-delete.js';
import { mailListStagedTool } from './tools/mail-list-staged.js';
import { mailUnstageTool } from './tools/mail-unstage.js';
import { mailCommitDeletionsTool } from './tools/mail-commit-deletions.js';
import { mailDeletionLogTool } from './tools/mail-deletion-log.js';
import { mailAnalyticsSummaryTool } from './tools/mail-analytics-summary.js';
import { mailAnalyticsQueryTool } from './tools/mail-analytics-query.js';
import { mailExportParquetTool } from './tools/mail-export-parquet.js';
import { mailExportOpenFormatTool } from './tools/mail-export-open-format.js';
import { mailImportOpenFormatTool } from './tools/mail-import-open-format.js';
import { mailWatchStartTool } from './tools/mail-watch-start.js';
import { mailWatchStopTool } from './tools/mail-watch-stop.js';
import { mailWatchStatusTool } from './tools/mail-watch-status.js';
import { mailFlagTool } from './tools/mail-flag.js';
import { mailMoveTool } from './tools/mail-move.js';
import { mailListFoldersTool } from './tools/mail-list-folders.js';
import { mailDailyDigestTool } from './tools/mail-daily-digest.js';
import { mailActionTool } from './tools/mail-action.js';
import { mailActionReceiptsTool } from './tools/mail-action-receipts.js';
import { mailActionBatchTool } from './tools/mail-action-batch.js';
import { mailListContextsTool } from './tools/mail-list-contexts.js';

export const allTools = [
  healthTool,
  mailAuthStartTool,
  mailAuthCompleteTool,
  mailListAccountsTool,
  mailSyncTool,
  mailSyncStatsTool,
  mailHealthTool,
  mailPreviewTool,
  mailSyncFailuresTool,
  mailSyncRetryTool,
  mailSyncScheduleTool,
  mailSyncResumeTool,
  mailListOriginalsTool,
  mailGetOriginalTool,
  mailMessageGroupTool,
  mailGroupingSetTool,
  mailGroupingRebuildTool,
  mailGraphRecoveryTool,
  mailSearchTool,
  mailGetThreadTool,
  mailListLabelsTool,
  mailApplyLabelTool,
  mailSendTool,
  mailListAttachmentsTool,
  mailGetAttachmentTool,
  mailListRulesTool,
  mailCreateRuleTool,
  mailDeleteRuleTool,
  mailApplyRuleTool,
  mailGetAuditLogTool,
  mailRollbackTool,
  mailSummarizeTool,
  mailDraftTool,
  mailSemanticSearchTool,
  mailTriageTool,
  mailComposeSuggestTool,
  mailParseQueryTool,
  mailExtractAttachmentsTool,
  mailIndexAttachmentTextTool,
  mailAttachmentStatsTool,
  mailFindDuplicatesTool,
  mailStageDeleteTool,
  mailListStagedTool,
  mailUnstageTool,
  mailCommitDeletionsTool,
  mailDeletionLogTool,
  mailAnalyticsSummaryTool,
  mailAnalyticsQueryTool,
  mailExportParquetTool,
  mailExportOpenFormatTool,
  mailImportOpenFormatTool,
  mailWatchStartTool,
  mailWatchStopTool,
  mailWatchStatusTool,
  mailFlagTool,
  mailMoveTool,
  mailListFoldersTool,
  mailDailyDigestTool,
  mailActionTool,
  mailActionReceiptsTool,
  mailActionBatchTool,
  mailListContextsTool,
];
