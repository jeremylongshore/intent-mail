import { safeDiagnostic } from '../security/diagnostics.js';
/**
 * Email Summarization Module
 *
 * AI-powered email summarization using the multi-provider router.
 * Provides structured summaries with action items, sentiment, and categorization.
 */

import { EmailSummarySchema, taskEmail } from './application-task.js';
export { EmailSummarySchema } from './application-task.js';
import type { Email as StorageEmail } from '../types/email.js';
import { MultiProviderRouter } from './router.js';

// ============================================================
// Types and Schemas
// ============================================================

/**
 * Sentiment classification for emails
 */
export type EmailSentiment = 'positive' | 'neutral' | 'negative' | 'urgent';

/**
 * Email category classification
 */
export type EmailCategory =
  | 'meeting'
  | 'newsletter'
  | 'action-required'
  | 'fyi'
  | 'personal'
  | 'commercial'
  | 'notification'
  | 'support'
  | 'other';

/**
 * Structured email summary
 */
export interface EmailSummary {
  /** Set by the application when no model summary was available. */
  unavailable?: true;
  /** One sentence summary */
  oneLiner: string;
  /** 3-5 key points as bullet points */
  keyPoints: string[];
  /** Extracted action items/todos */
  actionItems: string[];
  /** Sentiment classification */
  sentiment: EmailSentiment;
  /** Email category */
  category: EmailCategory;
}

// ============================================================
// Core Functions
// ============================================================

/** Singleton router instance */
let routerInstance: MultiProviderRouter | null = null;

/**
 * Get or create the AI router
 */
async function getRouter(): Promise<MultiProviderRouter> {
  if (!routerInstance) {
    routerInstance = await MultiProviderRouter.create();
  }
  return routerInstance;
}

/**
 * Parse and validate LLM response into EmailSummary
 */
function parseSummaryResponse(text: string): EmailSummary {
  // Try to extract JSON from response (handle markdown code blocks)
  let jsonStr = text.trim();

  // Remove markdown code blocks if present
  const jsonMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (jsonMatch) {
    jsonStr = jsonMatch[1].trim();
  }

  // Try to find JSON object
  const objectMatch = jsonStr.match(/\{[\s\S]*\}/);
  if (objectMatch) {
    jsonStr = objectMatch[0];
  }

  try {
    const parsed = JSON.parse(jsonStr);
    return EmailSummarySchema.parse(parsed);
  } catch (error) {
    // Return a fallback summary if parsing fails
    console.error('[summarizer] Failed to parse LLM response:', safeDiagnostic(error));
    return {
      unavailable: true,
      oneLiner: 'Unable to generate summary',
      keyPoints: ['Email content could not be analyzed'],
      actionItems: [],
      sentiment: 'neutral',
      category: 'other',
    };
  }
}

/**
 * Summarize a single email
 *
 * @param email - The email to summarize
 * @returns Structured email summary
 */
export async function summarizeEmail(email: StorageEmail): Promise<EmailSummary> {
  const router = await getRouter();
  const response = await router.runTask({ kind: 'summary', data: { email: taskEmail(email) } });
  return parseSummaryResponse(response);
}

/**
 * Summarize an email thread
 *
 * @param emails - Array of emails in the thread (chronological order)
 * @returns Structured summary of the entire thread
 */
export async function summarizeThread(emails: StorageEmail[]): Promise<EmailSummary> {
  if (emails.length === 0) {
    return {
      oneLiner: 'Empty thread',
      keyPoints: [],
      actionItems: [],
      sentiment: 'neutral',
      category: 'other',
    };
  }

  if (emails.length === 1) {
    return summarizeEmail(emails[0]);
  }

  const router = await getRouter();
  const response = await router.runTask({ kind: 'thread-summary', data: { messages: emails.map(email => taskEmail(email, 1000)) } });
  return parseSummaryResponse(response);
}

/**
 * Batch summarize multiple emails
 *
 * @param emails - Array of emails to summarize
 * @returns Map of email ID to summary
 */
export async function batchSummarize(
  emails: StorageEmail[]
): Promise<Map<string, EmailSummary>> {
  const results = new Map<string, EmailSummary>();

  // Process emails in parallel with concurrency limit
  const CONCURRENCY = 3;
  const chunks: StorageEmail[][] = [];

  for (let i = 0; i < emails.length; i += CONCURRENCY) {
    chunks.push(emails.slice(i, i + CONCURRENCY));
  }

  for (const chunk of chunks) {
    const summaries = await Promise.all(
      chunk.map(async (email) => {
        try {
          const summary = await summarizeEmail(email);
          return { id: String(email.id), summary };
        } catch (error) {
          console.error(`[summarizer] Failed to summarize email ${email.id}:`, safeDiagnostic(error));
          return {
            id: String(email.id),
            summary: {
              unavailable: true as const,
              oneLiner: 'Summarization failed',
              keyPoints: ['Error processing email'],
              actionItems: [],
              sentiment: 'neutral' as EmailSentiment,
              category: 'other' as EmailCategory,
            },
          };
        }
      })
    );

    for (const { id, summary } of summaries) {
      results.set(id, summary);
    }
  }

  return results;
}

/**
 * Quick summary - just the one-liner
 *
 * @param email - The email to summarize
 * @returns One sentence summary
 */
export async function quickSummary(email: StorageEmail): Promise<string> {
  const summary = await summarizeEmail(email);
  return summary.oneLiner;
}

// ============================================================
// Exports
// ============================================================

export type { StorageEmail as Email };
