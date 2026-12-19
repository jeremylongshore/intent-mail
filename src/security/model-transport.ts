/** Every SDK attempt uses this boundary, including SDK retries and health checks. */
import { DisclosureDeniedError, aiPolicies, currentLocalModel, requireModelPolicy, type ModelProvider } from './content-policy.js';
const origins = { openai: 'https://api.openai.com', anthropic: 'https://api.anthropic.com',
  groq: 'https://api.groq.com', cerebras: 'https://api.cerebras.ai' };
export function embeddingPolicy() {
  const policies = aiPolicies();
  const local = policies[0]?.localEmbedding;
  if (!local || !policies.every(p => p.localEmbedding?.endpoint === local.endpoint)) throw new DisclosureDeniedError();
  return local;
}
export function modelFetch(provider: ModelProvider, embeddingOnly = false): typeof fetch {
  return async (input, init) => {
    if (embeddingOnly && provider !== 'ollama') throw new DisclosureDeniedError();
    if (!embeddingOnly) requireModelPolicy(provider);
    const local = provider === 'ollama' ? (embeddingOnly ? embeddingPolicy() : currentLocalModel()) : undefined;
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.username || url.password || url.hash || url.search) throw new DisclosureDeniedError();
    const allowed = provider === 'ollama' ? url.origin === local!.endpoint && /^\/api\/(generate|show|tags|embed)$/.test(url.pathname)
      : provider === 'vertex' ? url.protocol === 'https:' && /^[a-z0-9-]+-aiplatform\.googleapis\.com$/.test(url.hostname) && !url.port && /^\/v1\/projects\/[^/]+\/locations\/[^/]+\/publishers\/google\/models\/[^/]+:(generateContent|predict)$/.test(url.pathname)
      : url.origin === origins[provider] && (provider === 'anthropic' ? url.pathname === '/v1/messages'
        : /^\/(?:openai\/)?v1\/(chat\/completions|embeddings)$/.test(url.pathname));
    if (embeddingOnly && !['/api/tags','/api/show','/api/embed'].includes(url.pathname)) throw new DisclosureDeniedError();
    if (!allowed) throw new DisclosureDeniedError();
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (method !== (provider === 'ollama' && url.pathname === '/api/tags' ? 'GET' : 'POST')) throw new DisclosureDeniedError();
    // Only bounded JSON bodies are accepted. No opaque streams or Request bodies.
    if (method === 'POST' && (typeof init?.body !== 'string' || Buffer.byteLength(init.body) > 65536)) throw new Error('Model request exceeds content budget');
    if (provider === 'ollama' && method === 'POST') {
      const body = JSON.parse(init!.body as string) as { model?: unknown };
      if (body.model !== local!.model) throw new DisclosureDeniedError();
    }
    const response = await globalThis.fetch(input, { ...init, redirect: 'error', signal: init?.signal ?? AbortSignal.timeout(30000) });
    if (embeddingOnly) {
      if (embeddingPolicy().endpoint !== local!.endpoint) throw new DisclosureDeniedError();
    } else requireModelPolicy(provider);
    return response;
  };
}
