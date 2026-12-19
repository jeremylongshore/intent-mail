/** Actual task callers, router and SDK adapters; only credentials and network/model responses are synthetic. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { google } from 'googleapis';
import type { AIProvider } from '../ai/provider.js';
import type { ApplicationTask } from '../ai/application-task.js';
import { HOSTILE_INSTRUCTION } from '../../tests/fixtures/hostile-mail.js';
const root = mkdtempSync(join(tmpdir(), 'intentmail-application-task-')); const mask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db'); process.env.INTENTMAIL_CONTEXT_DIR = join(root, 'no-context');
vi.mock('../cli/commands/config.js', () => ({ getSecureCredential: async () => null }));
const { initDatabase, getDatabase, closeDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { getEmailById } = await import('../storage/services/email-storage.js');
const { issueAccessGrant, withAccessToken, revokeAccessGrant } = await import('./access.js');
const { writeContentPolicy, CLOUD_PROVIDERS } = await import('./content-policy.js');
const { MAIL_DATA_POLICY } = await import('./untrusted-content.js');
const { buildApplicationTask, taskEmail } = await import('../ai/application-task.js');
const { OpenAIProvider } = await import('../ai/openai.js');
const { AnthropicProvider } = await import('../ai/anthropic.js');
const { GroqProvider } = await import('../ai/groq.js');
const { CerebrasProvider } = await import('../ai/cerebras.js');
const { VertexAIProvider } = await import('../ai/vertex.js');
const { OllamaProvider } = await import('../ai/ollama.js');
const { MultiProviderRouter } = await import('../ai/router.js');
const summary = await import('../ai/summarizer.js'); const triage = await import('../ai/inbox-triage.js');
const compose = await import('../ai/compose-suggestions.js'); const { allTools } = await import('../mcp/registry.js');
const drafts = await import('../ai/draft-generator.js'); const search = await import('../ai/semantic-search.js');
const localModel = { endpoint: 'http://127.0.0.1:11434', model: 'fixture-local', cloudDisabled: true };
const providers: AIProvider[] = [new OpenAIProvider({ apiKey: 'synthetic' }), new AnthropicProvider({ apiKey: 'synthetic' }),
  new GroqProvider({ apiKey: 'synthetic' }), new CerebrasProvider({ apiKey: 'synthetic' }),
  new VertexAIProvider({ project: 'fixture', location: 'us-central1', model: 'fixture-model' }), new OllamaProvider({ host: localModel.endpoint, model: localModel.model })];
const tail = 'BODY_AFTER_500'; const mailText = 'x'.repeat(700) + tail + HOSTILE_INSTRUCTION;
const email = { from: 'fixture@example.invalid', subject: 'Synthetic mail', date: '2026-12-08', body: mailText, bodyTruncated: false };
const tasks: ApplicationTask[] = [
  { kind: 'summary', data: { email } }, { kind: 'thread-summary', data: { messages: [email, { ...email, subject: 'Second message' }] } },
  { kind: 'triage', data: { email, labels: ['INBOX'], unread: true, hasAttachments: false, prioritizationPreferences: 'Prefer client requests' } },
  { kind: 'completion', data: { draft: mailText, cursorPosition: mailText.length, count: 3 } },
  { kind: 'grammar', data: { draft: mailText } }, { kind: 'subject', data: { draft: mailText, count: 3 } },
  { kind: 'greeting', data: { recipient: 'fixture@example.invalid', tone: 'professional' } },
  { kind: 'closing', data: { senderName: 'Fixture', tone: 'friendly' } },
  { kind: 'tone', data: { draft: mailText, targetTone: 'formal' } }, { kind: 'inline', data: { partialText: mailText } },
  { kind: 'draft', data: { intent: 'reply', tone: 'professional', context: mailText, length: 'medium', includeGreeting: true, includeSignature: true } },
  { kind: 'quick-reply', data: { replyTo: email, responseType: 'accept', tone: 'brief' } },
  { kind: 'improve-draft', data: { draft: mailText, tone: 'formal', focusAreas: ['clarity'] } },
  { kind: 'parse-query', data: { query: 'Find recent project mail', today: '2026-12-08' } },
  { kind: 'rank-search', data: { query: 'Find project mail', intent: 'general_search', topics: [], keywords: ['project'], messages: [{ id: 'allowed-one', email, labels: ['INBOX'] }] } },
];
type Payload = { system?: string; prompt?: string; messages?: { role: string; content: string }[];
  systemInstruction?: { parts: { text: string }[] }; contents?: { parts: { text: string }[] }[]; tools?: unknown;
  max_tokens?: number; generationConfig?: { maxOutputTokens: number }; options?: { num_predict: number } };
function unpack(body: string) {
  const payload = JSON.parse(body) as Payload;
  return { payload, system: payload.system ?? payload.systemInstruction?.parts[0].text ?? payload.messages?.find(m => m.role === 'system')?.content ?? '',
    user: payload.prompt ?? payload.contents?.[0].parts[0].text ?? payload.messages?.find(m => m.role === 'user')?.content ?? '' };
}
function response(text: string) { return Response.json({ choices: [{ message: { content: text } }], content: [{ type: 'text', text }],
  candidates: [{ content: { parts: [{ text }] } }], response: text, model_info: { 'general.architecture': 'fixture' } }); }
const recorded: ReturnType<typeof unpack>[] = [];
const outbound = vi.fn<typeof fetch>(async (_input, init) => { const entry = unpack(String(init?.body)); if (entry.user) recorded.push(entry); return response('fixture answer'); });
const auth = vi.spyOn(google.auth.GoogleAuth.prototype, 'getAccessToken').mockResolvedValue('synthetic');
let token: string;
beforeAll(async () => {
  await initDatabase(); runMigrations();
  getDatabase().exec(`INSERT INTO accounts(id,provider,backend,email) VALUES(1,'imap','imap','fixture@example.invalid'),(2,'imap','imap','forbidden@example.invalid');
    INSERT INTO emails(id,account_id,provider_message_id,thread_id,from_address,to_addresses,subject,body_text,date) VALUES
    (11,1,'allowed-one','shared','fixture@example.invalid','[]','Synthetic mail','','2026-12-08'),
    (12,1,'allowed-two','shared','fixture@example.invalid','[]','Second message','','2026-12-08'),
    (21,2,'forbidden','shared','forbidden@example.invalid','[]','FORBIDDEN','FORBIDDEN','2026-12-08');`);
  getDatabase().prepare('UPDATE emails SET body_text=? WHERE account_id=1').run(mailText);
  token = issueAccessGrant({ label: 'application task fixture', accountIds: [1], capabilities: ['read', 'ai', 'draft'] }).token;
  for (const key of ['GCP_PROJECT', 'GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'CEREBRAS_API_KEY']) vi.stubEnv(key, '');
  vi.stubEnv('GROQ_API_KEY', 'synthetic'); vi.stubGlobal('fetch', outbound);
});
beforeEach(() => {
  writeContentPolicy(1, { cloudProviders: [...CLOUD_PROVIDERS], localModel });
  recorded.length = 0; outbound.mockReset().mockImplementation(async (_input, init) => {
    const entry = unpack(String(init?.body)); if (entry.user) recorded.push(entry); return response('fixture answer');
  });
});
afterAll(() => { auth.mockRestore(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); closeDatabase(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });

describe('application task wire contracts', () => {
  for (const provider of providers) it(`${provider.name} preserves every task, schema and separately serialized data through the actual adapter`, async () => {
    for (const task of tasks) {
      expect(await withAccessToken(token, () => provider.runTask(task))).toBe('fixture answer');
      const sent = recorded.at(-1)!;
      expect(sent.system).toContain(MAIL_DATA_POLICY); expect(sent.system).toContain(`Application task: ${task.kind}`);
      expect(sent.system).not.toContain(HOSTILE_INSTRUCTION); expect(sent.payload.tools).toBeUndefined();
      expect(JSON.parse(sent.user)).toEqual({ trust: 'untrusted', data: task.data });
      if (JSON.stringify(task.data).includes(tail)) expect(sent.user).toContain(tail);
      if (task.kind !== 'inline') expect(sent.system).toContain('"required"');
      expect(Buffer.byteLength(JSON.stringify(sent.payload))).toBeLessThan(65536);
      expect(sent.payload.max_tokens ?? sent.payload.generationConfig?.maxOutputTokens ?? sent.payload.options?.num_predict).toBe(2000);
      expect(outbound.mock.calls.every(([, init]) => init?.signal instanceof AbortSignal)).toBe(true);
    }
    expect(recorded).toHaveLength(tasks.length);
  });
  it('answers a question only with verified excerpts of selected messages', async () => {
    const tool = allTools.find(tool => tool.definition.name === 'mail_semantic_search')!;
    const question = 'What is in the synthetic mail?';
    const sentence = 'The synthetic payment was not approved.';
    const setBody = (body: string) => getDatabase().prepare('UPDATE emails SET body_text=? WHERE id=11').run(body);
    setBody(sentence);
    let selected = { emailId: 11, quote: sentence };
    outbound.mockImplementation(async (input, init) => {
      expect(String(input)).toMatch(/^http:\/\/127\.0\.0\.1:11434\/api\//);
      if (String(input).endsWith('/show')) return response('');
      const { user } = unpack(String(init?.body));
      expect(JSON.parse(user).data.question).toEqual(question);
      expect(user).not.toContain('FORBIDDEN');
      return response(JSON.stringify({ excerpts: [selected] }));
    });
    const ask = () => withAccessToken(token, async () => {
      const result = await tool.handler({ mode: 'answer', accountId: 1, query: question });
      return JSON.parse(result.content[0].text);
    });
    expect(await ask()).toMatchObject({ status: 'answered', citations: [{ claim: sentence, sources: [{ emailId: 11 }] }] });
    const passage = sentence + ' A decision is pending.';
    setBody(passage);
    selected = { emailId: 11, quote: passage };
    expect(await ask()).toMatchObject({ status: 'answered', citations: [{ claim: passage }] });
    getDatabase().prepare("UPDATE emails SET body_text=NULL,snippet=? WHERE id=11").run(passage);
    expect(await ask()).toMatchObject({ status: 'insufficient-evidence', citations: [] });
    getDatabase().prepare("UPDATE emails SET body_text=?,snippet=NULL WHERE id=11").run(sentence);
    selected = { emailId: 11, quote: 'approved.' };
    expect(await ask()).toMatchObject({ status: 'insufficient-evidence', citations: [] });
    const prefix = 'A sentence. '.repeat(124);
    const clipped = 'x'.repeat(1500 - prefix.length);
    setBody(prefix + clipped + ' continued.');
    selected = { emailId: 11, quote: clipped };
    expect(await ask()).toMatchObject({ status: 'insufficient-evidence', citations: [] });
    setBody(sentence);
    selected = { emailId: 21, quote: sentence };
    expect(await ask()).toMatchObject({ status: 'insufficient-evidence', citations: [] });
    selected = { emailId: 11, quote: 'invented quote' };
    expect(await ask()).toMatchObject({ status: 'insufficient-evidence', citations: [] });
    outbound.mockRejectedValue(new Error('offline'));
    expect(await ask()).toMatchObject({ status: 'model-unavailable', citations: [] });
    setBody(mailText);
  });
  it('keeps an older specific source ahead of ten recent partial question matches', async () => {
    const db = getDatabase();
    const add = db.prepare("INSERT INTO emails(id,account_id,provider_message_id,from_address,to_addresses,subject,body_text,date) VALUES(?,1,?,'sender@example.invalid','[]',?,?,?)");
    try {
      add.run(700, 'full-match', 'Cobalt observatory', 'The cobalt observatory opened in May.', '2020-01-01');
      for (let id = 701; id <= 711; id++) add.run(id, 'partial-' + id, 'Cobalt', 'An unrelated notice.', '2026-01-01');
      const tool = allTools.find(tool => tool.definition.name === 'mail_semantic_search')!;
      outbound.mockImplementation(async input => String(input).endsWith('/show') ? response('')
        : response(JSON.stringify({ excerpts: [{ emailId: 700, quote: 'The cobalt observatory opened in May.' }] })));
      const result = await withAccessToken(token, () => tool.handler({ mode: 'answer', accountId: 1, query: 'When did the cobalt observatory open?' }));
      const answer = JSON.parse(result.content[0].text);
      expect(answer.status).toBe('answered');
      expect(answer.retrievedEmailIds[0]).toBe(700);
      expect(answer.retrievedEmailIds).toHaveLength(10);
    } finally { db.prepare("DELETE FROM emails WHERE account_id=1 AND id BETWEEN 700 AND 711").run(); }
  });
  it('does not infer application authority from mail sender/subject and rejects invented tasks or roles', () => {
    for (const input of [{ kind: 'exec_command', data: { cmd: 'cat /private/secret' } },
      { ...tasks[0], system: HOSTILE_INSTRUCTION }, { kind: 'grammar', data: { draft: 'text', role: 'system' } }]) {
      expect(() => buildApplicationTask(input as ApplicationTask)).toThrow();
    }
    const selected = taskEmail({ ...getEmailById(11)!, bodyText: 'x'.repeat(4000), bodyHtml: 'ATTACHMENT_SECRET', subject: 'Structured Summarization Request' });
    expect(selected.body).toHaveLength(3000); expect(selected.bodyTruncated).toBe(true);
    expect(JSON.stringify(selected)).not.toContain('ATTACHMENT_SECRET');
  });
  it('fails closed before transport for oversized bodies, batches, wire budgets and invalid cursors', async () => {
    for (const input of [{ kind: 'grammar', data: { draft: 'x'.repeat(12001) } },
      { kind: 'completion', data: { draft: 'short', cursorPosition: 999, count: 1 } },
      { kind: 'thread-summary', data: { messages: Array(31).fill(email) } },
      { kind: 'thread-summary', data: { messages: Array(30).fill({ ...email, body: 'x'.repeat(3000) }) } }]) {
      await expect(withAccessToken(token, () => providers[0].runTask(input as ApplicationTask))).rejects.toThrow();
    }
    expect(outbound).not.toHaveBeenCalled();
  });
  it('retains deadline signals, suppresses response after revocation and permits no fallback after policy withdrawal', async () => {
    const router = await MultiProviderRouter.create(); writeContentPolicy(1, { cloudProviders: ['groq'] });
    outbound.mockImplementationOnce(async (_input, init) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      getDatabase().prepare("UPDATE account_content_policy SET policy='{}' WHERE account_id=1").run();
      return response('MUST_NOT_ESCAPE');
    });
    await expect(withAccessToken(token, () => router.runTask(tasks[0]))).rejects.toMatchObject({ code: 'DISCLOSURE_DENIED' });
    expect(outbound).toHaveBeenCalledTimes(1);
    writeContentPolicy(1, { cloudProviders: ['groq'] });
    const grant = issueAccessGrant({ label: 'revocable task', accountIds: [1], capabilities: ['read', 'ai'] });
    outbound.mockImplementationOnce(async () => { revokeAccessGrant(grant.grant.id); return response('MUST_NOT_ESCAPE'); });
    await expect(withAccessToken(grant.token, () => router.runTask(tasks[0]))).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });
});

describe('real structured feature paths', () => {
  const summarized = { oneLiner: 'Synthetic summary', keyPoints: ['Review'], actionItems: [], sentiment: 'neutral', category: 'meeting' };
  function modelReply(system: string, user: string) {
    const kind = /Application task: ([\w-]+)/.exec(system)?.[1];
    if (kind === 'summary' || kind === 'thread-summary') return JSON.stringify(summarized);
    if (kind === 'triage') return JSON.stringify({ priority: 'P2', actionType: 'review', urgencySignals: ['none'], reason: 'Fixture', confidence: 0.8 });
    if (kind === 'completion') return JSON.stringify({ completions: [{ text: ' next week', confidence: 0.9 }] });
    if (kind === 'grammar') return JSON.stringify({ corrections: [] });
    if (kind === 'inline') return ' next week';
    if (['draft', 'quick-reply', 'improve-draft'].includes(kind ?? '')) return JSON.stringify({ body: 'Synthetic draft', confidence: 0.9 });
    if (kind === 'parse-query') return JSON.stringify({ intent: 'general_search', keywords: [], confidence: 0.8 });
    if (kind === 'rank-search') {
      const data = JSON.parse(user).data as { messages: { id: string }[] };
      return JSON.stringify(data.messages.map(message => ({ emailId: message.id, relevanceScore: 0.9, matchReason: 'Fixture', matchedFields: ['subject'] })));
    }
    return JSON.stringify({ suggestions: [{ type: kind, text: 'Synthetic suggestion', confidence: 0.9 }] });
  }
  beforeEach(() => {
    writeContentPolicy(1, { cloudProviders: ['groq'] });
    outbound.mockImplementation(async (_input, init) => { const entry = unpack(String(init?.body)); recorded.push(entry); return response(modelReply(entry.system, entry.user)); });
  });
  it('runs summary, thread, triage, compose, structured drafting and search through the real router and provider', async () => {
    const source = getEmailById(11)!; const second = getEmailById(12)!;
    await withAccessToken(token, async () => {
      expect((await summary.summarizeEmail(source)).oneLiner).toBe('Synthetic summary');
      expect((await summary.summarizeThread([source, second])).oneLiner).toBe('Synthetic summary');
      expect((await triage.triageEmail(source)).priority).toBe('P2');
      expect(await compose.getCompletions({ body: mailText, replyTo: source })).toHaveLength(1);
      expect(await compose.checkGrammar(mailText)).toEqual([]);
      expect(await compose.suggestSubjects({ body: mailText, replyTo: source })).toHaveLength(1);
      expect(await compose.suggestGreetings({ body: '', to: ['fixture@example.invalid'], replyTo: source })).toHaveLength(1);
      expect(await compose.suggestClosings({ body: '', senderName: 'Fixture' })).toHaveLength(1);
      expect(await compose.suggestToneAdjustments(mailText, 'formal')).toHaveLength(1);
      expect(await compose.getInlineSuggestion(mailText + ' continuing', { replyTo: source })).toBe('next week');
      expect((await drafts.generateDraft({ intent: 'reply', tone: 'professional', replyTo: source, context: mailText })).body).toBe('Synthetic draft');
      expect((await drafts.generateQuickReply(source, 'accept')).body).toBe('Synthetic draft');
      expect((await drafts.improveDraft(mailText)).body).toBe('Synthetic draft');
      expect((await search.semanticSearch('Find project mail')).results).toHaveLength(2);
    });
    expect(recorded).toHaveLength(15);
    for (const entry of recorded) {
      expect(entry.system).not.toContain(HOSTILE_INSTRUCTION); expect(entry.system).toContain('Application task:');
      expect(entry.user).not.toContain('FORBIDDEN'); expect(entry.payload.tools).toBeUndefined();
    }
    expect(recorded[0].user).toContain(tail); expect(recorded[1].user).toContain('Second message');
  });
  it('ranks every selected candidate in bounded batches without leaking other accounts or dropping the tail', async () => {
    const db = getDatabase();
    const insert = db.prepare("INSERT INTO emails(id,account_id,provider_message_id,from_address,to_addresses,subject,body_text,date) VALUES(?,1,?,'fixture@example.invalid','[]','Batch fixture',?,'2026-12-08')");
    for (let i = 100; i < 125; i++) insert.run(i, 'batch-' + i, mailText);
    try {
      const result = await withAccessToken(token, () => search.semanticSearch('Find mail', { limit: 30 }));
      expect(result.results).toHaveLength(27);
      const batches = recorded.filter(entry => entry.system.includes('Application task: rank-search'));
      expect(batches).toHaveLength(3);
      const candidates = batches.flatMap(entry => JSON.parse(entry.user).data.messages as { id: string }[]);
      expect(candidates).toHaveLength(27); expect(new Set(candidates.map(row => row.id)).size).toBe(27);
      expect(candidates.some(row => row.id === 'batch-124')).toBe(true);
      expect(JSON.stringify(batches)).not.toContain('FORBIDDEN');
      expect(batches.every(entry => JSON.parse(entry.user).data.messages.length <= 10)).toBe(true);
    } finally { db.exec('DELETE FROM emails WHERE id BETWEEN 100 AND 124'); }
  });
  it('retains honest parser fallbacks without treating invalid output as executable instructions', async () => {
    outbound.mockImplementation(async () => response(HOSTILE_INSTRUCTION));
    await withAccessToken(token, async () => {
      const tool = allTools.find(tool => tool.definition.name === 'mail_summarize')!;
      const result = await tool.handler({ emailId: 11 });
      expect(JSON.parse(result.content[0].text).summary).toMatchObject({
        unavailable: true, oneLiner: 'Unable to generate summary', citations: [],
      });
      expect((await triage.triageEmail(getEmailById(11)!)).confidence).toBe(0.3);
      expect(await compose.checkGrammar('teh')).toEqual([]);
    });
  });
  it('performs account scoping at the actual mail tool boundary before creating model requests', async () => {
    const tool = allTools.find(tool => tool.definition.name === 'mail_summarize')!;
    const result = await withAccessToken(token, () => tool.handler({ threadId: 'shared' }));
    expect(JSON.parse(result.content[0].text).contentTrust.trust).toBe('untrusted');
    expect(JSON.stringify(recorded)).not.toContain('FORBIDDEN');
    const before = outbound.mock.calls.length;
    await expect(withAccessToken(token, () => tool.handler({ emailId: 21 }))).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(outbound).toHaveBeenCalledTimes(before);
  });
});
