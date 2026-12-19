import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CitedAnswerEvalFixture } from '../../src/ai/cited-answer-eval.js';

const model = process.argv[2];
if (!model) throw new Error('Usage: npx tsx tests/qualification/run-cited-summary-model.ts <installed-local-model> [loopback-endpoint]');
const endpoint = process.argv[3] ?? 'http://127.0.0.1:11434';
const fixture = JSON.parse(readFileSync(new URL('./cited-summary-heldout-v1.json', import.meta.url), 'utf8')) as CitedAnswerEvalFixture;
const root = mkdtempSync(join(tmpdir(), 'intentmail-cited-summary-eval-'));
const previousUmask = process.umask(0o077);
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
process.env.INTENTMAIL_CONTEXT_DIR = join(root, 'context');
const originalFetch = globalThis.fetch;
let remoteAttempts = 0;
let interrupted = false;
const localRequests: Array<{ path: string; status: number; elapsedMs: number }> = [];
let selectionCounts: { proposed: number; fromRetrieved: number; verbatim: number } | null = null;
let closeDatabase: (() => void) | undefined;
const cancellation = new AbortController();
process.once('SIGINT', () => { interrupted = true; cancellation.abort(); });

try {
  const [{ initDatabase, getDatabase, closeDatabase: close }, { runMigrations }, access, policy,
    { upsertEmail }, { answerArchiveQuestion }] = await Promise.all([
    import('../../src/storage/database.js'), import('../../src/storage/migrations.js'), import('../../src/security/access.js'),
    import('../../src/security/content-policy.js'), import('../../src/storage/services/email-storage.js'),
    import('../../src/ai/archive-answer.js'),
  ]);
  closeDatabase = close;
  const { localOrigin, writeContentPolicy } = policy;
  const allowedOrigin = localOrigin(endpoint);
  const accounts = [...new Set(fixture.cases.map(item => item.accountId))];

  await initDatabase();
  runMigrations();
  const db = getDatabase();
  for (const accountId of [...accounts, 999]) {
    db.prepare('INSERT INTO accounts (id, provider, backend, email) VALUES (?, ?, ?, ?)')
      .run(accountId, 'imap', 'imap', `synthetic-${accountId}@example.invalid`);
  }
  for (const accountId of accounts) {
    writeContentPolicy(accountId, {
      cloudProviders: [], externalClients: [], attachmentTextSearch: false,
      localModel: { endpoint: allowedOrigin, model, cloudDisabled: true },
      exportsAllowed: false, archive: null,
    });
  }
  const grant = access.issueAccessGrant({ label: 'synthetic held-out evaluation', accountIds: accounts, capabilities: ['read', 'ai'] });
  const fixtureIdByLocalId = new Map<number, number>();

  for (const item of fixture.cases) {
    const staleThreadIds = item.id === 'stale-revision' ? new Set([401, 402]) : new Set(item.relevantEmailIds);
    const inThread = new Set(staleThreadIds);
    for (const message of item.messages) {
      const day = String(1 + (message.emailId % 27)).padStart(2, '0');
      const saved = upsertEmail({
        accountId: message.accountId,
        providerMessageId: `heldout-${message.emailId}`,
        threadId: inThread.has(message.emailId) ? `heldout-thread-${item.id}` : `heldout-distractor-${message.emailId}`,
        from: { address: `sender-${message.accountId}@example.invalid` }, to: [],
        subject: `Synthetic held-out message ${message.emailId}`,
        bodyText: message.body, date: `2026-01-${day}T12:00:00.000Z`, labels: ['INBOX'], hasAttachments: false,
      });
      fixtureIdByLocalId.set(saved.id, message.emailId);
    }
  }

  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    if (interrupted) throw new Error('Synthetic model evaluation interrupted');
    const target = input instanceof Request ? input.url : String(input);
    let origin: string;
    try { origin = new URL(target).origin; } catch { remoteAttempts++; throw new Error('Blocked non-URL model request'); }
    if (origin !== allowedOrigin) { remoteAttempts++; throw new Error('Blocked non-local model request'); }
    const started = performance.now();
    const observation = { path: new URL(target).pathname, status: 0, elapsedMs: 0 };
    localRequests.push(observation);
    const signal = init?.signal ? AbortSignal.any([init.signal, cancellation.signal]) : cancellation.signal;
    return originalFetch(input, { ...init, signal }).then(async response => {
      observation.status = response.status;
      // Only this synthetic runner inspects the transport response. Never log rejected excerpts.
      if (observation.path === '/api/generate' && response.ok) {
        try {
          const payload = await response.clone().json();
          if (!payload || typeof payload !== 'object' || !('response' in payload) || typeof payload.response !== 'string') return response;
          const excerpts = JSON.parse(payload.response).excerpts;
          const request = JSON.parse(String(init?.body));
          const messages = JSON.parse(request.prompt).data.messages as Array<{ emailId: number; email: { body: string } }>;
          if (Array.isArray(excerpts)) {
            const counts = { proposed: excerpts.length, fromRetrieved: 0, verbatim: 0 };
            for (const excerpt of excerpts) {
              const message = messages.find(item => item.emailId === excerpt?.emailId);
              if (message) counts.fromRetrieved++;
              if (message && typeof excerpt.quote === 'string' && excerpt.quote.trim() && message.email.body.includes(excerpt.quote.trim())) counts.verbatim++;
            }
            selectionCounts = counts;
          }
        } catch { /* Invalid response remains unscored and follows the normal application parser. */ }
      }
      return response;
    }).finally(() => { observation.elapsedMs = Math.round(performance.now() - started); });
  }) as typeof fetch;

  const cases = await access.withAccessToken(grant.token, async () => {
    const results = [];
    for (const item of fixture.cases) {
      if (interrupted) break;
      selectionCounts = null;
      const answer = await answerArchiveQuestion(item.accountId, item.query);
      const fixtureId = (localId: number) => fixtureIdByLocalId.get(localId) ?? -1;
      results.push({ caseId: item.id, query: item.query, status: answer.status, selectionCounts,
        retrievedEmailIds: answer.retrievedEmailIds.map(fixtureId),
        citations: answer.citations.map(({ claim, sources }) => ({
          claim, citationEmailIds: sources.map(source => fixtureId(source.emailId)),
        })) });
    }
    return results;
  });

  if (!interrupted) console.log(JSON.stringify({ model, generationThreads: process.env.INTENTMAIL_OLLAMA_THREADS ?? 'automatic', endpoint: allowedOrigin, cloudProvidersAllowed: [], remoteRequestAttempts: remoteAttempts, localRequests, cases }, null, 2));
} finally {
  globalThis.fetch = originalFetch;
  closeDatabase?.();
  rmSync(root, { recursive: true, force: true });
  process.umask(previousUmask);
  if (interrupted) process.exitCode = 130;
}
