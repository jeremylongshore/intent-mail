import { buildApplicationTask, type ApplicationTask } from './application-task.js';
import { MAIL_DATA_POLICY } from '../security/untrusted-content.js';
import { safeDiagnostic } from '../security/diagnostics.js';
import { googleLibrary } from '../connectors/google-library.js';
import { requireModelPolicy, rethrowDisclosure } from '../security/content-policy.js';
import { modelFetch } from '../security/model-transport.js';
import type {
  AIProvider,
  EmailContext,
  Email,
  EmailThread,
  SearchResult,
} from './provider.js';
import {
  buildDraftPrompt,
  buildSummarizePrompt,
  buildSearchPrompt,
  buildReplyPrompt,
  parseSearchRankings,
  keywordSearch,
} from './prompts.js';

interface VertexConfig {
  project: string;
  location: string;
  model?: string;
}

/**
 * Vertex AI (Gemini) provider implementation
 */
export class VertexAIProvider implements AIProvider {
  readonly name = 'vertex';
  readonly model: string;
  private auth = new (googleLibrary().auth.GoogleAuth)({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
  private endpoint: string;

  constructor(config: VertexConfig) {
    this.model = config.model ?? 'gemini-2.0-flash-exp';
    if (![config.project, config.location, this.model].every(v => /^[a-zA-Z0-9_.-]+$/.test(v))) throw new Error('Invalid Vertex configuration');
    this.endpoint = `https://${config.location}-aiplatform.googleapis.com/v1/projects/${config.project}/locations/${config.location}/publishers/google/models/${this.model}:generateContent`;
  }
  private async generate(prompt: string, system = MAIL_DATA_POLICY, maxOutputTokens = 1000) {
    requireModelPolicy(this.name);
    const token = await this.auth.getAccessToken();
    requireModelPolicy(this.name);
    const response = await modelFetch('vertex')(this.endpoint, { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, generationConfig: { maxOutputTokens }, contents: [{ role: 'user', parts: [{ text: prompt }] }] }) });
    if (!response.ok) throw new Error('Vertex request failed');
    const result = await response.json() as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    requireModelPolicy(this.name);
    return { response: result };
  }

  async runTask(task: ApplicationTask): Promise<string> {
    requireModelPolicy(this.name);
    const { system, user } = buildApplicationTask(task);
    const result = await this.generate(user, system, 2000);
    return result.response.candidates?.[0]?.content?.parts?.map(part => part.text ?? '').join('') ?? '';
  }

  async generateDraft(context: EmailContext): Promise<string> {
    requireModelPolicy(this.name);
    const prompt = buildDraftPrompt(context);

    try {
      const result = await this.generate(prompt);
      const response = result.response;
      return response.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
    } catch (error) {
      rethrowDisclosure(error);
      console.error(`[${this.name}] Error in generateDraft:`, safeDiagnostic(error));
      throw error;
    }
  }

  async summarize(emails: Email[]): Promise<string> {
    requireModelPolicy(this.name);
    if (emails.length === 0) {
      return 'No emails to summarize.';
    }

    const prompt = buildSummarizePrompt(emails);

    try {
      const result = await this.generate(prompt);
      const response = result.response;
      return response.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
    } catch (error) {
      rethrowDisclosure(error);
      console.error(`[${this.name}] Error in summarize:`, safeDiagnostic(error));
      throw error;
    }
  }

  async search(query: string, emails: Email[]): Promise<SearchResult[]> {
    requireModelPolicy(this.name);
    if (emails.length === 0) {
      return [];
    }

    const prompt = buildSearchPrompt(query, emails);

    try {
      const result = await this.generate(prompt);
      const response = result.response;
      const text = response.candidates?.[0]?.content?.parts?.[0]?.text ?? '[]';

      requireModelPolicy(this.name);
      const rankings = parseSearchRankings(text);

      return rankings
        .filter((r) => r.index >= 0 && r.index < emails.length)
        .sort((a, b) => b.score - a.score)
        .map((r) => ({
          email: emails[r.index],
          score: r.score / 100,
          snippet: r.reason,
        }));
    } catch (error) {
      rethrowDisclosure(error);
      console.error(`[${this.name}] Error in search, falling back to keyword search:`, safeDiagnostic(error));
      requireModelPolicy(this.name);
      return keywordSearch(query, emails);
    }
  }

  async suggestReply(thread: EmailThread): Promise<string> {
    requireModelPolicy(this.name);
    if (thread.messages.length === 0) {
      return '';
    }

    const prompt = buildReplyPrompt(thread);

    try {
      const result = await this.generate(prompt);
      const response = result.response;
      return response.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
    } catch (error) {
      rethrowDisclosure(error);
      console.error(`[${this.name}] Error in suggestReply:`, safeDiagnostic(error));
      throw error;
    }
  }

  async isConfigured(): Promise<boolean> {
    try {
      const result = await this.generate('Say "ok"');
      return !!result.response;
    } catch {
      return false;
    }
  }
}
