import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root = mkdtempSync(join(tmpdir(), 'intentmail-ai-dispatch-'));
const mask = process.umask(); process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const effects = vi.hoisted(() => ({ first: vi.fn(), second: vi.fn() }));
vi.mock('../ai/groq.js', () => ({ GroqProvider: class { name = 'groq'; generateDraft = effects.first; } }));
vi.mock('../ai/cerebras.js', () => ({ CerebrasProvider: class { name = 'cerebras'; generateDraft = effects.second; } }));
vi.mock('../cli/commands/config.js', () => ({ getSecureCredential: async () => null }));
const { initDatabase, getDatabase, closeDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { issueAccessGrant, revokeAccessGrant, withAccessToken } = await import('./access.js');
const { writeContentPolicy } = await import('./content-policy.js');
const { MultiProviderRouter } = await import('../ai/router.js');
beforeAll(async () => {
  for (const key of ['GCP_PROJECT', 'GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) vi.stubEnv(key, '');
  vi.stubEnv('GROQ_API_KEY', 'synthetic-fixture'); vi.stubEnv('CEREBRAS_API_KEY', 'synthetic-fixture');
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected network'); }));
  await initDatabase(); runMigrations();
  getDatabase().exec("INSERT INTO accounts(id,provider,backend,email) VALUES(1,'imap','imap','fixture@example.invalid')");
  writeContentPolicy(1, { cloudProviders: ['groq', 'cerebras'] });
});
afterAll(() => { closeDatabase(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });
describe('real AI router dispatch and failover boundaries', () => {
  it('denies read-only model dispatch and does not fall back after revocation during a failed provider call', async () => {
    const router = await MultiProviderRouter.create();
    const reader = issueAccessGrant({ label: 'reader', accountIds: [1] });
    await expect(withAccessToken(reader.token, () => router.generateDraft({ context: 'synthetic' }))).rejects.toThrow('Access denied');
    expect(effects.first).not.toHaveBeenCalled(); expect(effects.second).not.toHaveBeenCalled();
    const grant = issueAccessGrant({ label: 'model fixture', accountIds: [1], capabilities: ['read', 'ai'] });
    effects.first.mockImplementationOnce(async () => { revokeAccessGrant(grant.grant.id); throw new Error('synthetic failure'); });
    await expect(withAccessToken(grant.token, () => router.generateDraft({ context: 'synthetic' }))).rejects.toThrow('Access denied');
    expect(effects.first).toHaveBeenCalledTimes(1); expect(effects.second).not.toHaveBeenCalled();
  });
  it('suppresses a successful response revoked during generation without trying another provider', async () => {
    const router = await MultiProviderRouter.create();
    const grant = issueAccessGrant({ label: 'model fixture', accountIds: [1], capabilities: ['read', 'ai'] });
    effects.first.mockImplementationOnce(async () => { revokeAccessGrant(grant.grant.id); return 'must not escape'; });
    await expect(withAccessToken(grant.token, () => router.generateDraft({ context: 'synthetic' }))).rejects.toThrow('Access denied');
    expect(effects.second).not.toHaveBeenCalled();
    const valid = issueAccessGrant({ label: 'working model fixture', accountIds: [1], capabilities: ['read', 'ai'] });
    effects.first.mockResolvedValueOnce('synthetic success');
    expect(await withAccessToken(valid.token, () => router.generateDraft({ context: 'synthetic' }))).toBe('synthetic success');
  });
});
