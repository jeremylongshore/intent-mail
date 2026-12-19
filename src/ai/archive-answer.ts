import { withAccount } from '../security/access.js';
import { currentLocalModel, rethrowDisclosure } from '../security/content-policy.js';
import { getEmailById, searchEmails } from '../storage/services/email-storage.js';
import { AnswerSelectionSchema, taskEmail } from './application-task.js';
import { citationSources, type ClaimCitation } from './citations.js';
import { OllamaProvider } from './ollama.js';
import { parseQueryLocally } from './semantic-search.js';

type ArchiveAnswer = {
  status: 'answered' | 'insufficient-evidence' | 'model-unavailable';
  citations: ClaimCitation[];
  retrievedEmailIds: number[];
};

const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });

function containsWholeSentences(text: string, quote: string, truncated: boolean): boolean {
  const starts = new Set<number>();
  for (const { index, segment } of sentences.segment(text)) {
    starts.add(index + segment.length - segment.trimStart().length);
    // The final segment at a clipping boundary may continue beyond the model's view.
    if (truncated && index + segment.length === text.length) break;
    const end = index + segment.trimEnd().length;
    const start = end - quote.length;
    if (starts.has(start) && text.slice(start, end) === quote) return true;
  }
  return false;
}

export function answerArchiveQuestion(accountId: number, question: string): Promise<ArchiveAnswer> {
  return withAccount(accountId, async () => {
    const policy = currentLocalModel();
    const words = parseQueryLocally(question).keywords.flatMap(word => word.match(/[\p{L}\p{N}]+/gu) ?? []);
    const query = [...new Set(words)].map(word => JSON.stringify(word)).join(' OR ');
    const emails = query ? searchEmails({ accountId, query, limit: 10, offset: 0 }).items : [];
    const retrievedEmailIds = emails.map(email => email.id);
    const insufficient = { status: 'insufficient-evidence' as const, citations: [], retrievedEmailIds };
    if (!emails.length) return insufficient;

    const messages = emails.map(email => ({ emailId: email.id, email: taskEmail(email, 1500) }));
    const provider = new OllamaProvider({ host: policy.endpoint, model: policy.model });
    try {
      const response = await provider.runTask({ kind: 'answer-question', data: { question, messages } });
      const { excerpts } = AnswerSelectionSchema.parse(JSON.parse(response));
      if (!excerpts.length) return insufficient;
      const citations: ClaimCitation[] = [];
      for (const { emailId, quote } of excerpts) {
        const supplied = messages.find(message => message.emailId === emailId);
        if (!supplied || !containsWholeSentences(supplied.email.body, quote, supplied.email.bodyTruncated)) return insufficient;
        const current = getEmailById(emailId);
        if (!current?.bodyText || current.accountId !== accountId) return insufficient;
        const latest = taskEmail(current, 1500);
        if (latest.body !== supplied.email.body || latest.bodyTruncated !== supplied.email.bodyTruncated) return insufficient;
        citations.push({ claim: quote, sources: citationSources([current]) });
      }
      return { status: 'answered', citations, retrievedEmailIds };
    } catch (error) {
      rethrowDisclosure(error);
      return { status: 'model-unavailable', citations: [], retrievedEmailIds };
    }
  });
}
