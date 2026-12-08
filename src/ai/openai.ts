import { buildApplicationTask, type ApplicationTask } from './application-task.js';
import { MAIL_DATA_POLICY } from '../security/untrusted-content.js';
import { requireModelPolicy, rethrowDisclosure } from '../security/content-policy.js';
import { modelFetch } from '../security/model-transport.js';
import { safeDiagnostic } from '../security/diagnostics.js';
import OpenAI from 'openai';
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

interface OpenAIConfig {
  apiKey: string;
  model?: string;
}

/**
 * OpenAI (GPT) provider implementation
 */
export class OpenAIProvider implements AIProvider {
  readonly name = 'openai';
  readonly model: string;
  private client: OpenAI;

  constructor(config: OpenAIConfig) {
    this.model = config.model ?? 'gpt-4o-mini';
    this.client = new OpenAI({
      baseURL: 'https://api.openai.com/v1',
      apiKey: config.apiKey,
      fetch: modelFetch('openai'), timeout: 30000, maxRetries: 0,
    });
  }

  async runTask(task: ApplicationTask): Promise<string> {
    requireModelPolicy(this.name);
    const { system, user } = buildApplicationTask(task);
    const response = await this.client.chat.completions.create({
      model: this.model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], max_tokens: 2000,
    });
    requireModelPolicy(this.name);
    return response.choices[0]?.message?.content ?? '';
  }

  async generateDraft(context: EmailContext): Promise<string> {
    requireModelPolicy(this.name);
    const prompt = buildDraftPrompt(context);

    try {
      requireModelPolicy(this.name);
      const response = await this.client.chat.completions.create({
        model: this.model,
        messages: [{ role: 'system', content: MAIL_DATA_POLICY }, { role: 'user', content: prompt }],
        max_tokens: 1000,
      });
      requireModelPolicy(this.name);
      return response.choices[0]?.message?.content ?? '';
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
      requireModelPolicy(this.name);
      const response = await this.client.chat.completions.create({
        model: this.model,
        messages: [{ role: 'system', content: MAIL_DATA_POLICY }, { role: 'user', content: prompt }],
        max_tokens: 1000,
      });
      requireModelPolicy(this.name);
      return response.choices[0]?.message?.content ?? '';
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
      requireModelPolicy(this.name);
      const response = await this.client.chat.completions.create({
        model: this.model,
        messages: [{ role: 'system', content: MAIL_DATA_POLICY }, { role: 'user', content: prompt }],
        max_tokens: 1000,
      });
      const text = response.choices[0]?.message?.content ?? '[]';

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
      requireModelPolicy(this.name);
      const response = await this.client.chat.completions.create({
        model: this.model,
        messages: [{ role: 'system', content: MAIL_DATA_POLICY }, { role: 'user', content: prompt }],
        max_tokens: 1000,
      });
      requireModelPolicy(this.name);
      return response.choices[0]?.message?.content ?? '';
    } catch (error) {
      rethrowDisclosure(error);
      console.error(`[${this.name}] Error in suggestReply:`, safeDiagnostic(error));
      throw error;
    }
  }

  async isConfigured(): Promise<boolean> {
    try {
      requireModelPolicy(this.name);
      const response = await this.client.chat.completions.create({
        model: this.model,
        messages: [{ role: 'user', content: 'Say "ok"' }],
        max_tokens: 10,
      });
      requireModelPolicy(this.name);
      return !!response.choices[0]?.message?.content;
    } catch {
      return false;
    }
  }
}
