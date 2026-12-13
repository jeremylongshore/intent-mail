import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { google } from 'googleapis';
import type { AIProvider, Email } from '../ai/provider.js';
const root = mkdtempSync(join(tmpdir(), 'intentmail-disclosure-'));
const mask = process.umask(); process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
vi.mock('../cli/commands/config.js', () => ({ getSecureCredential: async () => null }));
const { initDatabase, getDatabase, closeDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { issueAccessGrant, withAccessToken, withAccount } = await import('./access.js');
const { writeContentPolicy, readContentPolicy, CLOUD_PROVIDERS, ContentPolicySchema } = await import('./content-policy.js');
const { modelFetch } = await import('./model-transport.js');
const { OpenAIProvider } = await import('../ai/openai.js');
const { AnthropicProvider } = await import('../ai/anthropic.js');
const { GroqProvider } = await import('../ai/groq.js');
const { CerebrasProvider } = await import('../ai/cerebras.js');
const { VertexAIProvider } = await import('../ai/vertex.js');
const { OllamaProvider } = await import('../ai/ollama.js');
const { MultiProviderRouter } = await import('../ai/router.js');
const { buildDraftPrompt, buildSummarizePrompt, buildSearchPrompt, buildReplyPrompt } = await import('../ai/prompts.js');
const localModel = { endpoint: 'http://127.0.0.1:11434', model: 'fixture-local', cloudDisabled: true };
const canary = 'SYNTHETIC_MAIL_CONTENT_CANARY';
const email: Email = { id: '1', from: 'fixture@example.invalid', to: 'recipient@example.invalid', subject: 'fixture', date: '2026-01-01', body: canary };
const providers: AIProvider[] = [new OpenAIProvider({ apiKey: 'synthetic' }), new AnthropicProvider({ apiKey: 'synthetic' }),
  new GroqProvider({ apiKey: 'synthetic' }), new CerebrasProvider({ apiKey: 'synthetic' }),
  new VertexAIProvider({ project: 'fixture', location: 'us-central1', model: 'fixture-model' }),
  new OllamaProvider({ host: localModel.endpoint, model: localModel.model })];
const calls: [string, (p: AIProvider) => Promise<unknown>][] = [
  ['application task', p => p.runTask({ kind: 'grammar', data: { draft: canary } })],
  ['draft', p => p.generateDraft({ context: canary })], ['summary', p => p.summarize([email])],
  ['search', p => p.search('fixture', [email])], ['reply', p => p.suggestReply({ id: 'thread', subject: 'fixture', messages: [email] })],
];
function response() { return Response.json({ choices: [{ message: { content: 'fixture answer' } }],
  content: [{ type: 'text', text: 'fixture answer' }], candidates: [{ content: { parts: [{ text: 'fixture answer' }] } }],
  response: 'fixture answer', model_info: { 'general.architecture': 'fixture' } }); }
const realFetch = globalThis.fetch;
const outbound = vi.fn<typeof fetch>(async () => response());
const auth = vi.spyOn(google.auth.GoogleAuth.prototype, 'getAccessToken').mockResolvedValue('synthetic');
let token: string; let mixed: string;
function rawPolicy(value: unknown, account = 1) { getDatabase().prepare('UPDATE account_content_policy SET policy=? WHERE account_id=?').run(JSON.stringify(value), account); }
beforeAll(async () => {
  await initDatabase(); runMigrations();
  getDatabase().exec("INSERT INTO accounts(id,provider,backend,email) VALUES(1,'imap','imap','first@example.invalid'),(2,'imap','imap','second@example.invalid')");
  token = issueAccessGrant({ label: 'model policy fixture', accountIds: [1], capabilities: ['read', 'ai', 'sync'] }).token;
  mixed = issueAccessGrant({ label: 'mixed fixture', accountIds: [1, 2], capabilities: ['read', 'ai'] }).token;
  for (const key of ['GCP_PROJECT', 'GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) vi.stubEnv(key, '');
  vi.stubEnv('GROQ_API_KEY', 'synthetic'); vi.stubEnv('CEREBRAS_API_KEY', 'synthetic');
  vi.stubGlobal('fetch', outbound);
});
beforeEach(() => { writeContentPolicy(1, {}); writeContentPolicy(2, {}); outbound.mockReset().mockImplementation(async () => response()); auth.mockClear(); });
afterAll(() => { auth.mockRestore(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); closeDatabase(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });
describe('account disclosure and real model adapters', () => {
  for (const provider of providers) {
    for (const [name, invoke] of calls) it(`${provider.name} ${name} rejects canary content without any network or ADC call by default`, async () => {
      await expect(withAccessToken(token, () => invoke(provider))).rejects.toMatchObject({ code: 'DISCLOSURE_DENIED' });
      expect(outbound).not.toHaveBeenCalled(); expect(auth).not.toHaveBeenCalled();
    });
    it(`${provider.name} health checks also honor default denial`, async () => {
      expect(await withAccessToken(token, () => provider.isConfigured())).toBe(false);
      expect(outbound).not.toHaveBeenCalled(); expect(auth).not.toHaveBeenCalled();
    });
    it(`${provider.name} permits explicitly approved content through the actual adapter and rejects subsequent revocation`, async () => {
      writeContentPolicy(1, { cloudProviders: [...CLOUD_PROVIDERS], localModel });
      expect(await withAccessToken(token, () => provider.generateDraft({ context: canary }))).toBe('fixture answer');
      const bodies = outbound.mock.calls.map(([, init]) => String(init?.body));
      expect(bodies.some(body => body.includes(canary))).toBe(true);
      expect(outbound.mock.calls.every(([, init]) => init?.redirect === 'error')).toBe(true);
      outbound.mockClear(); writeContentPolicy(1, {});
      await expect(withAccessToken(token, () => provider.generateDraft({ context: canary }))).rejects.toMatchObject({ code: 'DISCLOSURE_DENIED' });
      expect(outbound).not.toHaveBeenCalled();
    });
  }
  it('requires authorization even for direct provider methods and owner-managed policy changes', async () => {
    writeContentPolicy(1, { cloudProviders: ['openai'] });
    await expect(providers[0].generateDraft({ context: canary })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await expect(withAccessToken(token, () => writeContentPolicy(1, {}))).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(outbound).not.toHaveBeenCalled();
  });
  it('uses the intersection for mixed requests and permits an explicitly narrowed account', async () => {
    writeContentPolicy(1, { cloudProviders: ['openai'] });
    await expect(withAccessToken(mixed, () => providers[0].generateDraft({ context: canary }))).rejects.toMatchObject({ code: 'DISCLOSURE_DENIED' });
    expect(outbound).not.toHaveBeenCalled();
    expect(await withAccessToken(mixed, () => withAccount(1, () => providers[0].generateDraft({ context: canary })))).toBe('fixture answer');
  });
  it('fails closed for malformed policy storage and unsupported destinations', async () => {
    rawPolicy({ cloudProviders: ['unknown'] }); expect(() => readContentPolicy(1)).toThrow('disclosure');
    expect(() => writeContentPolicy(99, {})).toThrow('unavailable');
    expect(() => writeContentPolicy(1, { telemetry: true })).toThrow();
    expect(readContentPolicy(2)).toEqual({ cloudProviders: [], externalClients: [], attachmentTextSearch: false, localModel: null, exportsAllowed: false, archive: null });
    getDatabase().exec('DELETE FROM account_content_policy WHERE account_id=2');
    expect(readContentPolicy(2).cloudProviders).toEqual([]);
  });
  it('aborts responses when consent is withdrawn during network completion, including search fallback', async () => {
    for (const provider of providers) {
      writeContentPolicy(1, { cloudProviders: [...CLOUD_PROVIDERS], localModel });
      outbound.mockImplementationOnce(async () => { rawPolicy({}); return response(); });
      await expect(withAccessToken(token, () => provider.search('fixture', [email]))).rejects.toMatchObject({ code: 'DISCLOSURE_DENIED' });
    }
  });
  it('checks Vertex again after ADC and before sending mail content', async () => {
    writeContentPolicy(1, { cloudProviders: ['vertex'] });
    auth.mockImplementationOnce(async () => { rawPolicy({}); return 'synthetic'; });
    await expect(withAccessToken(token, () => providers[4].generateDraft({ context: canary }))).rejects.toMatchObject({ code: 'DISCLOSURE_DENIED' });
    expect(outbound).not.toHaveBeenCalled();
  });
  it('does not try credentialed cloud fallbacks without consent and supports approved fallback', async () => {
    const router = await MultiProviderRouter.create();
    await expect(withAccessToken(token, () => router.generateDraft({ context: canary }))).rejects.toMatchObject({ code: 'DISCLOSURE_DENIED' });
    await expect(withAccessToken(token, () => router.checkHealth())).rejects.toMatchObject({ code: 'DISCLOSURE_DENIED' });
    expect(outbound).not.toHaveBeenCalled();
    writeContentPolicy(1, { cloudProviders: ['groq', 'cerebras'] });
    outbound.mockImplementationOnce(async () => new Response('', { status: 503 }));
    expect(await withAccessToken(token, () => router.generateDraft({ context: canary }))).toBe('fixture answer');
    expect(outbound.mock.calls.map(([url]) => String(url))).toEqual(['https://api.groq.com/openai/v1/chat/completions', 'https://api.cerebras.ai/v1/chat/completions']);
  });
  it('covers the full six-provider fallback chain and skips every unapproved destination', async () => {
    vi.stubEnv('GCP_PROJECT', 'synthetic-project'); vi.stubEnv('OPENAI_API_KEY', 'synthetic'); vi.stubEnv('ANTHROPIC_API_KEY', 'synthetic');
    const diagnostics = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const router = await MultiProviderRouter.create();
      await expect(withAccessToken(token, () => router.generateDraft({ context: canary }))).rejects.toMatchObject({ code: 'DISCLOSURE_DENIED' });
      expect(outbound).not.toHaveBeenCalled(); expect(auth).not.toHaveBeenCalled();
      writeContentPolicy(1, { cloudProviders: [...CLOUD_PROVIDERS], localModel });
      outbound.mockImplementation(async input => {
        const url = String(input);
        return url.endsWith('/api/show') || url.includes('api.anthropic.com') ? response() : new Response(canary, { status: 503 });
      });
      expect(await withAccessToken(token, () => router.generateDraft({ context: canary }))).toBe('fixture answer');
      expect(outbound.mock.calls.map(([url]) => new URL(String(url)).hostname)).toEqual([
        '127.0.0.1', '127.0.0.1', 'us-central1-aiplatform.googleapis.com', 'api.groq.com', 'api.cerebras.ai', 'api.openai.com', 'api.anthropic.com',
      ]);
      expect(JSON.stringify(diagnostics.mock.calls)).not.toContain(canary);
      writeContentPolicy(1, { cloudProviders: ['anthropic'] }); outbound.mockClear(); auth.mockClear();
      expect(await withAccessToken(token, () => router.generateDraft({ context: canary }))).toBe('fixture answer');
      expect(outbound).toHaveBeenCalledTimes(1); expect(auth).not.toHaveBeenCalled();
      expect(String(outbound.mock.calls[0][0])).toBe('https://api.anthropic.com/v1/messages');
    } finally {
      diagnostics.mockRestore(); vi.stubEnv('GCP_PROJECT', ''); vi.stubEnv('OPENAI_API_KEY', ''); vi.stubEnv('ANTHROPIC_API_KEY', '');
    }
  });
  it('rechecks the failed provider policy before fallback and never treats revocation as availability failure', async () => {
    const router = await MultiProviderRouter.create(); writeContentPolicy(1, { cloudProviders: ['groq', 'cerebras'] });
    outbound.mockImplementationOnce(async () => { rawPolicy({ cloudProviders: ['cerebras'] }); throw new Error('synthetic network failure'); });
    await expect(withAccessToken(token, () => router.generateDraft({ context: canary }))).rejects.toMatchObject({ code: 'DISCLOSURE_DENIED' });
    expect(outbound).toHaveBeenCalledTimes(1);
  });
  it('local-only router operation uses numeric loopback and does not fall back to cloud after failure', async () => {
    const router = await MultiProviderRouter.create(); writeContentPolicy(1, { localModel });
    expect(await withAccessToken(token, () => router.generateDraft({ context: canary }))).toBe('fixture answer');
    expect(outbound.mock.calls.every(([url]) => String(url).startsWith(localModel.endpoint))).toBe(true);
    outbound.mockClear().mockRejectedValue(new Error('local model down'));
    await expect(withAccessToken(token, () => router.generateDraft({ context: canary }))).rejects.toThrow('All providers failed');
    expect(outbound).toHaveBeenCalledTimes(1); expect(String(outbound.mock.calls[0][0])).toBe(`${localModel.endpoint}/api/show`);
  });
  it('rejects cloud aliases and policy model changes before disclosing to local generate', async () => {
    writeContentPolicy(1, { localModel });
    for (const metadata of [{ remote_host: 'https://ollama.com', model_info: { x: 1 } }, { remote_model: 'remote', model_info: { x: 1 } }, {}]) {
      outbound.mockClear().mockResolvedValueOnce(Response.json(metadata));
      await expect(withAccessToken(token, () => providers[5].generateDraft({ context: canary }))).rejects.toMatchObject({ code: 'DISCLOSURE_DENIED' });
      expect(outbound).toHaveBeenCalledTimes(1); expect(String(outbound.mock.calls[0][1]?.body)).not.toContain(canary);
    }
    outbound.mockClear().mockImplementationOnce(async () => { rawPolicy({ localModel: { ...localModel, model: 'replacement' } }); return response(); });
    await expect(withAccessToken(token, () => providers[5].generateDraft({ context: canary }))).rejects.toMatchObject({ code: 'DISCLOSURE_DENIED' });
    expect(outbound).toHaveBeenCalledTimes(1);
  });
  it('rejects nonlocal Ollama configuration and mismatched mixed-account models', async () => {
    for (const endpoint of ['https://ollama.com', 'http://localhost:11434', 'http://127.0.0.1:11434/proxy', 'http://user@127.0.0.1:11434', 'http://127.0.0.1:11434?remote=1']) {
      expect(() => ContentPolicySchema.parse({ localModel: { ...localModel, endpoint } })).toThrow();
    }
    expect(() => writeContentPolicy(1, { localModel: { ...localModel, cloudDisabled: false } })).toThrow();
    expect(() => writeContentPolicy(1, { localModel: { ...localModel, model: 'fixture:cloud' } })).toThrow();
    writeContentPolicy(1, { localModel }); writeContentPolicy(2, { localModel: { ...localModel, model: 'other-local' } });
    await expect(withAccessToken(mixed, () => providers[5].generateDraft({ context: canary }))).rejects.toMatchObject({ code: 'DISCLOSURE_DENIED' });
    expect(outbound).not.toHaveBeenCalled();
  });
  it('refuses a real local HTTP redirect before the canary body reaches its target', async () => {
    let targetRequests = 0;
    const server = createServer((req, res) => {
      req.resume();
      if (req.url === '/api/generate') { res.writeHead(307, { Location: '/redirect-target' }); res.end(); }
      else { targetRequests++; res.end('unexpected redirect'); }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      writeContentPolicy(1, { localModel: { ...localModel, endpoint } });
      outbound.mockImplementation(realFetch);
      await expect(withAccessToken(token, () => modelFetch('ollama')(`${endpoint}/api/generate`, {
        method: 'POST', body: JSON.stringify({ model: localModel.model, prompt: canary }),
      }))).rejects.toThrow('fetch failed');
      expect(targetRequests).toBe(0);
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });
  it('bounds JSON requests, pins endpoint paths, and denies embeddings without account consent', async () => {
    await expect(withAccessToken(token, () => modelFetch('openai')('https://api.openai.com/v1/embeddings', { method: 'POST', body: JSON.stringify({ input: canary }) }))).rejects.toMatchObject({ code: 'DISCLOSURE_DENIED' });
    writeContentPolicy(1, { cloudProviders: ['openai'] });
    for (const url of ['https://evil.example.invalid/v1/chat/completions', 'https://api.openai.com/v1/files', 'https://api.openai.com/v1/chat/completions?content=secret']) {
      await expect(withAccessToken(token, () => modelFetch('openai')(url, { method: 'POST', body: '{}' }))).rejects.toMatchObject({ code: 'DISCLOSURE_DENIED' });
    }
    await expect(withAccessToken(token, () => modelFetch('openai')('https://api.openai.com/v1/chat/completions', { method: 'POST', body: 'x'.repeat(65537) }))).rejects.toThrow('budget');
    expect(outbound).not.toHaveBeenCalled();
  });
  it('minimizes fields and bounds prompts without silently dropping whole messages', () => {
    const secret = 'SYNTHETIC_ATTACHMENT_SECRET'; const rich = { ...email, attachment: secret, rawHeaders: secret, bodyHtml: secret };
    for (const prompt of [buildDraftPrompt({ context: canary }), buildSummarizePrompt([rich]), buildSearchPrompt('fixture', [rich]), buildReplyPrompt({ id: 'thread', subject: 'fixture', messages: [rich] })]) {
      expect(prompt).toContain(canary); expect(prompt).not.toContain(secret);
    }
    const huge = { ...email, body: 'x'.repeat(100000) + secret, from: 'f'.repeat(10000), subject: 's'.repeat(10000) };
    expect(buildSummarizePrompt([huge]).length).toBeLessThan(2000);
    expect(buildReplyPrompt({ id: 't', subject: huge.subject, messages: [huge] }).length).toBeLessThan(3000);
    expect(() => buildSummarizePrompt(Array(31).fill(email))).toThrow('budget');
    expect(() => buildReplyPrompt({ id: 't', subject: 'fixture', messages: Array(11).fill(email) })).toThrow('budget');
  });
});
