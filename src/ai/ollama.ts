import { z } from 'zod';
import { AnswerSelectionSchema, buildApplicationTask, type ApplicationTask } from './application-task.js';
import { MAIL_DATA_POLICY } from '../security/untrusted-content.js';
import { safeDiagnostic } from '../security/diagnostics.js';
import { currentLocalModel, DisclosureDeniedError, rethrowDisclosure } from '../security/content-policy.js';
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

interface OllamaConfig {
  host: string;
  model?: string;
}

interface OllamaResponse {
  model: string;
  response: string;
  done: boolean;
}

/**
 * Ollama (local LLM) provider implementation
 */
export class OllamaProvider implements AIProvider {
  readonly name = 'ollama';
  readonly model: string;
  private host: string;

  constructor(config: OllamaConfig) {
    this.host = config.host.replace(/\/$/, ''); // Remove trailing slash
    this.model = config.model ?? 'llama3.2';
  }

  private assertConfiguration(): void {
    const policy = currentLocalModel();
    if (this.host !== policy.endpoint || this.model !== policy.model) throw new DisclosureDeniedError();
  }

  private async generate(prompt: string, system = MAIL_DATA_POLICY, maxOutputTokens?: number, format?: z.core.JSONSchema.JSONSchema): Promise<string> {
    this.assertConfiguration();
    const request = modelFetch('ollama');
    // Check installed model metadata without disclosing prompt/mail content.
    const show = await request(`${this.host}/api/show`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: this.model }) });
    if (!show.ok) throw new Error('Local model is unavailable');
    const metadata = await show.json() as { remote_host?: unknown; remote_model?: unknown; model_info?: unknown };
    if (metadata.remote_host || metadata.remote_model || !metadata.model_info || typeof metadata.model_info !== 'object' || !Object.keys(metadata.model_info).length) throw new DisclosureDeniedError();
    this.assertConfiguration();
    const threadSetting = process.env.INTENTMAIL_OLLAMA_THREADS;
    if (threadSetting !== undefined && !/^(?:[1-9]|[1-5][0-9]|6[0-4])$/.test(threadSetting)) {
      throw new Error('INTENTMAIL_OLLAMA_THREADS must be an integer from 1 to 64');
    }
    const options = {
      ...(maxOutputTokens === undefined ? {} : { num_predict: maxOutputTokens }),
      ...(format ? { temperature: 0 } : {}),
      ...(threadSetting === undefined ? {} : { num_thread: Number(threadSetting) }),
    };
    const response = await request(`${this.host}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // Structured answers can prefill ten messages on a CPU-only archive host.
      ...(format ? { signal: AbortSignal.timeout(120_000) } : {}),
      body: JSON.stringify({
        model: this.model,
        prompt,
        system,
        ...(Object.keys(options).length ? { options } : {}),
        ...(format ? { format } : {}),
        stream: false,
      }),
    });

    if (!response.ok) {
      throw new Error(`Ollama API error: ${response.status}`);
    }

    const data = await response.json() as OllamaResponse;
    this.assertConfiguration();
    return data.response;
  }

  async runTask(task: ApplicationTask): Promise<string> {
    this.assertConfiguration();
    const { system, user } = buildApplicationTask(task);
    if (task.kind === 'answer-question') return this.generate(user, system, 512, z.toJSONSchema(AnswerSelectionSchema));
    return this.generate(user, system, 2000);
  }

  async generateDraft(context: EmailContext): Promise<string> {
    this.assertConfiguration();
    const prompt = buildDraftPrompt(context);

    try {
      return await this.generate(prompt);
    } catch (error) {
      rethrowDisclosure(error);
      console.error(`[${this.name}] Error in generateDraft:`, safeDiagnostic(error));
      throw error;
    }
  }

  async summarize(emails: Email[]): Promise<string> {
    this.assertConfiguration();
    if (emails.length === 0) {
      return 'No emails to summarize.';
    }

    const prompt = buildSummarizePrompt(emails);

    try {
      return await this.generate(prompt);
    } catch (error) {
      rethrowDisclosure(error);
      console.error(`[${this.name}] Error in summarize:`, safeDiagnostic(error));
      throw error;
    }
  }

  async search(query: string, emails: Email[]): Promise<SearchResult[]> {
    this.assertConfiguration();
    if (emails.length === 0) {
      return [];
    }

    const prompt = buildSearchPrompt(query, emails);

    try {
      const text = await this.generate(prompt);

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
      this.assertConfiguration();
      return keywordSearch(query, emails);
    }
  }

  async suggestReply(thread: EmailThread): Promise<string> {
    this.assertConfiguration();
    if (thread.messages.length === 0) {
      return '';
    }

    const prompt = buildReplyPrompt(thread);

    try {
      return await this.generate(prompt);
    } catch (error) {
      rethrowDisclosure(error);
      console.error(`[${this.name}] Error in suggestReply:`, safeDiagnostic(error));
      throw error;
    }
  }

  async isConfigured(): Promise<boolean> {
    try {
      const policy = currentLocalModel();
      if (this.host !== policy.endpoint || this.model !== policy.model) return false;
      const response = await modelFetch('ollama')(`${this.host}/api/tags`, {
        method: 'GET',
      });
      return response.ok;
    } catch {
      return false;
    }
  }
}
