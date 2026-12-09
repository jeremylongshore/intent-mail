import { diagnosticError } from '../../security/diagnostics.js';
import { secureTool } from '../../security/tool-policy.js';
import { withAnalyticsArchive } from '../../analytics/archive-session.js';
/**
 * Mail Export Parquet Tool
 *
 * Export email data to Parquet format for data science tools.
 */

import { z } from 'zod';
import * as path from 'path';
import { statSync } from 'node:fs';
import {
  initDuckDB,
  exportEmailsToParquet,
  exportAttachmentsToParquet,
} from '../../analytics/index.js';
import { syncAllEmails } from '../../analytics/sync-to-duckdb.js';
import { EXPORTS_DIR } from '../../config.js';
import { assertPrivateStatePath } from '../../storage/private-state.js';

/**
 * Default safe export directory
 */
const SAFE_EXPORT_BASE = EXPORTS_DIR;

/**
 * Validate output directory to prevent path traversal attacks
 */
function validateOutputDir(outputDir: string | undefined): string {
  if (!outputDir) {
    return SAFE_EXPORT_BASE;
  }

  // Resolve to absolute path
  const resolved = path.resolve(outputDir);

  const relative = path.relative(SAFE_EXPORT_BASE, resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw diagnosticError('INVALID_EXPORT_PATH');
  }

  // Additional check: no path traversal sequences in original input
  if (outputDir.includes('..')) {
    throw diagnosticError('INVALID_EXPORT_PATH');
  }

  return assertPrivateStatePath(resolved, true);
}

/**
 * Input schema for mail_export_parquet
 */
const MailExportParquetInputSchema = z.object({
  type: z.enum(['emails', 'attachments', 'both']).default('emails').describe('What to export'),
  accountId: z.number().int().positive().optional().describe('Filter by specific account ID'),
  syncFirst: z.boolean().default(true).describe('Sync SQLite to DuckDB before export'),
  outputDir: z.string().optional().describe('Custom output directory'),
});

/**
 * Output schema for mail_export_parquet
 */
const MailExportParquetOutputSchema = z.object({
  exports: z.array(z.object({
    type: z.string(),
    success: z.boolean(),
    filePath: z.string(),
    rowCount: z.number(),
    sizeHuman: z.string(),
    duration: z.number(),
    error: z.string().optional(),
  })),
  existingExports: z.array(z.object({
    filename: z.string(),
    path: z.string(),
    sizeHuman: z.string(),
    createdAt: z.string(),
  })),
  usage: z.object({
    pandas: z.string(),
    polars: z.string(),
    duckdb: z.string(),
  }),
});

/**
 * Format bytes to human readable
 */
function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  const value = bytes / Math.pow(1024, i);
  return `${value.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/**
 * Mail export parquet tool definition and handler
 */
export const mailExportParquetTool = secureTool({
  definition: {
    name: 'mail_export_parquet',
    description: `Export email data to Parquet format.

Parquet is the standard format for data science and analytics tools:
- pandas: df = pd.read_parquet('emails.parquet')
- polars: df = pl.read_parquet('emails.parquet')
- DuckDB: SELECT * FROM 'emails.parquet'
- BigQuery: Load directly as external table
- Spark: spark.read.parquet('emails.parquet')

Exports are compressed with zstd for optimal size/speed.`,
    inputSchema: {
      type: 'object' as const,
      properties: {
        type: {
          type: 'string',
          enum: ['emails', 'attachments', 'both'],
          description: 'What to export (default: emails)',
          default: 'emails',
        },
        accountId: {
          type: 'number',
          description: 'Filter by specific account ID',
        },
        syncFirst: {
          type: 'boolean',
          description: 'Sync SQLite to DuckDB before export (default true)',
          default: true,
        },
        outputDir: {
          type: 'string',
          description: 'Custom output directory',
        },
      },
    },
  },

  handler: async (args: unknown) => withAnalyticsArchive(async () => {
    const input = MailExportParquetInputSchema.parse(args);

    // Validate output directory to prevent path traversal
    const safeOutputDir = validateOutputDir(input.outputDir);

    // Initialize DuckDB
    await initDuckDB();

    // Sync if requested
    if (input.syncFirst) {
      await syncAllEmails(input.accountId);
    }

    const exports: Array<{
      type: string;
      success: boolean;
      filePath: string;
      rowCount: number;
      sizeHuman: string;
      duration: number;
      error?: string;
    }> = [];

    // Export emails
    if (input.type === 'emails' || input.type === 'both') {
      const result = await exportEmailsToParquet(
        input.outputDir ? `${safeOutputDir}/emails.parquet` : undefined,
        input.accountId
      );
      exports.push({
        type: 'emails',
        success: result.success,
        filePath: result.filePath,
        rowCount: result.rowCount,
        sizeHuman: formatBytes(result.sizeBytes),
        duration: result.duration,
        error: result.error,
      });
    }

    // Export attachments
    if (input.type === 'attachments' || input.type === 'both') {
      const result = await exportAttachmentsToParquet(
        input.outputDir ? `${safeOutputDir}/attachments.parquet` : undefined,
        input.accountId
      );
      exports.push({
        type: 'attachments',
        success: result.success,
        filePath: result.filePath,
        rowCount: result.rowCount,
        sizeHuman: formatBytes(result.sizeBytes),
        duration: result.duration,
        error: result.error,
      });
    }

    // Only report files produced by this scoped request. Historical files have
    // no durable account ownership metadata and may contain other accounts.
    const existingExports = exports.filter(e => e.success).map((e) => ({
      filename: path.basename(e.filePath),
      path: e.filePath,
      sizeHuman: e.sizeHuman,
      createdAt: statSync(e.filePath).birthtime.toISOString(),
    }));

    // Get file path for usage examples
    const emailsPath = exports.find((e) => e.type === 'emails')?.filePath || 'emails.parquet';

    const output = {
      exports,
      existingExports,
      usage: {
        pandas: `import pandas as pd\ndf = pd.read_parquet('${emailsPath}')`,
        polars: `import polars as pl\ndf = pl.read_parquet('${emailsPath}')`,
        duckdb: `SELECT * FROM '${emailsPath}' LIMIT 10`,
      },
    };

    const validated = MailExportParquetOutputSchema.parse(output);

    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(validated, null, 2),
        },
      ],
    };
  }),
});

export type MailExportParquetInput = z.infer<typeof MailExportParquetInputSchema>;
export type MailExportParquetOutput = z.infer<typeof MailExportParquetOutputSchema>;
