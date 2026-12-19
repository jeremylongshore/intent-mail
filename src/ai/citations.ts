import type { Email } from '../types/email.js';
import type { EmailSummary } from './summarizer.js';

/** Metadata-only source reference; callers must still resolve it through account authorization. */
export interface CitationSource {
  emailId: number;
  accountId: number;
  providerMessageId: string;
  subject: string;
  date: string;
}

export interface ClaimCitation {
  claim: string;
  sources: CitationSource[];
}

export function citationSources(emails: readonly Email[]): CitationSource[] {
  return emails.map(({ id: emailId, accountId, providerMessageId, subject, date }) => ({
    emailId, accountId, providerMessageId, subject, date,
  }));
}

/** Attach every generated summary claim to the exact authorized messages used to produce it. */
export function citeSummary(summary: EmailSummary, emails: readonly Email[]): ClaimCitation[] {
  if (summary.unavailable || emails.length === 0) return [];
  const sources = citationSources(emails);
  const claims = [
    summary.oneLiner,
    ...summary.keyPoints,
    ...summary.actionItems,
    `Sentiment: ${summary.sentiment}`,
    `Category: ${summary.category}`,
  ];
  return claims
    .filter(claim => claim.trim().length > 0)
    .map(claim => ({ claim, sources }));
}
