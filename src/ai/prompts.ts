import { z } from 'zod';
import type { EmailContext, Email, EmailThread } from './provider.js';

/**
 * Tone instructions for email drafting
 */
// Bounded field selection: never serialize entire archive records or attachments.
function clip(value: string, limit: number): string { return value.slice(0, limit); }
function checkBatch(emails: Email[], limit = 30): void {
  if (emails.length > limit) throw new Error('Model batch exceeds content budget');
}
export const TONE_INSTRUCTIONS: Record<string, string> = {
  formal: 'Use formal, professional language with proper salutations.',
  casual: 'Use casual, friendly language.',
  friendly: 'Use warm, personable language.',
  professional: 'Use clear, professional language.',
};

/**
 * Build prompt for email draft generation
 */
export function buildDraftPrompt(context: EmailContext): string {
  const toneInstruction = context.tone ? TONE_INSTRUCTIONS[context.tone] : '';

  return `Generate a professional email draft with the following details:
${context.to ? `To: ${clip(context.to, 254)}` : ''}
${context.subject ? `Subject: ${clip(context.subject, 300)}` : ''}
${context.context ? `Context/Purpose: ${clip(context.context, 8000)}` : ''}
${toneInstruction ? `Tone: ${toneInstruction}` : ''}

Generate only the email body, no subject line or headers. Be concise and professional.`;
}

/**
 * Build prompt for email summarization
 */
export function buildSummarizePrompt(emails: Email[]): string {
  checkBatch(emails);
  const emailSummaries = emails.map((e, i) =>
    `Email ${i + 1}:
From: ${clip(e.from, 254)}
Subject: ${clip(e.subject, 300)}
Date: ${clip(e.date, 40)}
Body: ${e.body.substring(0, 500)}${e.body.length > 500 ? '...' : ''}`
  ).join('\n\n');

  return `Summarize the following ${emails.length} emails concisely. Highlight key action items, important dates, and main topics.

${emailSummaries}

Provide a brief summary (2-3 paragraphs max):`;
}

/**
 * Build prompt for semantic search
 */
export function buildSearchPrompt(query: string, emails: Email[]): string {
  checkBatch(emails);
  const emailList = emails.map((e, i) =>
    `[${i}] From: ${clip(e.from, 254)} | Subject: ${clip(e.subject, 300)} | Preview: ${e.body.substring(0, 200)}`
  ).join('\n');

  return `Given the search query: "${clip(query, 1000)}"

Rank these emails by relevance (0-100 score). Return ONLY a JSON array with format:
[{"index": 0, "score": 85, "reason": "brief reason"}]

Emails:
${emailList}

Return only the JSON array, no other text:`;
}

/**
 * Build prompt for reply suggestion
 */
export function buildReplyPrompt(thread: EmailThread): string {
  checkBatch(thread.messages, 10);
  const threadContext = thread.messages.map((m) =>
    `From: ${clip(m.from, 254)}
Date: ${clip(m.date, 40)}
${clip(m.body, 2000)}`
  ).join('\n---\n');

  return `Given this email thread, suggest a professional reply to the most recent message.

Thread Subject: ${clip(thread.subject, 300)}

${threadContext}

Generate a concise, professional reply. Include only the email body, no headers:`;
}

/**
 * Zod schema for search ranking results from LLM
 */
export const SearchRankingSchema = z.object({
  index: z.number().int(),
  score: z.number().min(0).max(100),
  reason: z.string(),
});

export const SearchRankingsSchema = z.array(SearchRankingSchema);

export type SearchRanking = z.infer<typeof SearchRankingSchema>;

/**
 * Parse and validate search rankings from LLM response
 */
export function parseSearchRankings(text: string): SearchRanking[] {
  // Extract JSON from response (handle markdown code blocks)
  const jsonMatch = text.match(/\[[\s\S]*?\]/);
  if (!jsonMatch) {
    return [];
  }

  try {
    const parsed = JSON.parse(jsonMatch[0]);
    return SearchRankingsSchema.parse(parsed);
  } catch {
    return [];
  }
}

/**
 * Basic keyword search fallback
 */
export function keywordSearch(query: string, emails: Email[]): Array<{ email: Email; score: number; snippet: string }> {
  const lowerQuery = query.toLowerCase();
  return emails
    .filter((e) =>
      e.subject.toLowerCase().includes(lowerQuery) ||
      e.body.toLowerCase().includes(lowerQuery) ||
      e.from.toLowerCase().includes(lowerQuery)
    )
    .map((email) => ({
      email,
      score: 0.5,
      snippet: email.body.substring(0, 100),
    }));
}
