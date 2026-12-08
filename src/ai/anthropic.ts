import { buildApplicationTask, type ApplicationTask } from './application-task.js';
import { MAIL_DATA_POLICY } from '../security/untrusted-content.js';
import { requireModelPolicy, rethrowDisclosure } from '../security/content-policy.js';
import { modelFetch } from '../security/model-transport.js';
import { safeDiagnostic } from '../security/diagnostics.js';
import Anthropic from '@anthropic-ai/sdk';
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

interface AnthropicConfig {
  apiKey: string;
  model?: string;
}

/**
 * Anthropic (Claude) provider implementation
 */
export class AnthropicProvider implements AIProvider {
  readonly name = 'anthropic';
  readonly model: string;
  private client: Anthropic;

  constructor(config: AnthropicConfig) {
    this.model = config.model ?? 'claude-3-5-sonnet-latest';
    this.client = new Anthropic({
      baseURL: 'https://api.anthropic.com',
      apiKey: config.apiKey,
      fetch: modelFetch('anthropic'), timeout: 30000, maxRetries: 0,
    });
  }

  private extractText(response: Anthropic.Message): string {
    const textBlock = response.content.find((block) => block.type === 'text');
    return textBlock?.type === 'text' ? textBlock.text : '';
  }

  async runTask(task: ApplicationTask): Promise<string> {
    requireModelPolicy(this.name);
    const { system, user } = buildApplicationTask(task);
    const response = await this.client.messages.create({
      model: this.model, system, messages: [{ role: 'user', content: user }], max_tokens: 2000,
    });
    requireModelPolicy(this.name);
    return response.content.filter(block => block.type === 'text').map(block => block.text).join('');
  }

  async generateDraft(context: EmailContext): Promise<string> {
    requireModelPolicy(this.name);
    const prompt = buildDraftPrompt(context);

    try {
      requireModelPolicy(this.name);
      const response = await this.client.messages.create({
        model: this.model,
        system: MAIL_DATA_POLICY,
        max_tokens: 1000,
        messages: [{ role: 'user', content: prompt }],
      });
      requireModelPolicy(this.name);
      return this.extractText(response);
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
      const response = await this.client.messages.create({
        model: this.model,
        system: MAIL_DATA_POLICY,
        max_tokens: 1000,
        messages: [{ role: 'user', content: prompt }],
      });
      requireModelPolicy(this.name);
      return this.extractText(response);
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
      const response = await this.client.messages.create({
        model: this.model,
        system: MAIL_DATA_POLICY,
        max_tokens: 1000,
        messages: [{ role: 'user', content: prompt }],
      });
      const text = this.extractText(response);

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
      const response = await this.client.messages.create({
        model: this.model,
        system: MAIL_DATA_POLICY,
        max_tokens: 1000,
        messages: [{ role: 'user', content: prompt }],
      });
      requireModelPolicy(this.name);
      return this.extractText(response);
    } catch (error) {
      rethrowDisclosure(error);
      console.error(`[${this.name}] Error in suggestReply:`, safeDiagnostic(error));
      throw error;
    }
  }

  async isConfigured(): Promise<boolean> {
    try {
      requireModelPolicy(this.name);
      const response = await this.client.messages.create({
        model: this.model,
        system: MAIL_DATA_POLICY,
        max_tokens: 10,
        messages: [{ role: 'user', content: 'Say "ok"' }],
      });
      requireModelPolicy(this.name);
      return response.content.length > 0;
    } catch {
      return false;
    }
  }
}
