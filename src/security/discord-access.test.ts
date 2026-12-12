import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageFlags, type ButtonInteraction, type ChatInputCommandInteraction, type Client } from 'discord.js';
const root = mkdtempSync(join(tmpdir(), 'intentmail-discord-access-'));
const mask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
process.env.INTENTMAIL_DISCORD_BINDINGS_FILE = join(root, 'bindings.json');
const ai = vi.hoisted(() => ({ generate: vi.fn() }));
const semantic = vi.hoisted(() => ({ search: vi.fn() }));
vi.mock('../ai/draft-generator.js', () => ({ generateDraft: ai.generate }));
vi.mock('../ai/semantic-search.js', () => ({ semanticSearch: semantic.search }));
const { initDatabase, closeDatabase, getDatabase } = await import('../storage/database.js');
const { runMigrations } = await import('../storage/migrations.js');
const { issueAccessGrant, revokeAccessGrant } = await import('./access.js');
const { writeAccessTokenFile } = await import('./credential-file.js');
const { readDiscordBindings, withDiscordUser, withDiscordInteraction } = await import('../discord/access.js');
const { executeInboxCommand } = await import('../discord/commands/inbox.js');
const { executeReadCommand } = await import('../discord/commands/read.js');
const { executeSearchCommand } = await import('../discord/commands/search.js');
const { executeComposeCommand, getUserDraft, updateUserDraft, clearUserDraft, sendUserDraft } = await import('../discord/commands/compose.js');
const { handleUnavailableDiscordControl } = await import('../discord/index.js');
const { NotificationManager } = await import('../discord/notifications.js');
const { MockEmailConnector } = await import('../agents/email-connector.js');
const { writeContentPolicy } = await import('./content-policy.js');
type Binding = { accountId: number; credentialFile: string; notifications?: boolean };
const users: Record<string, Binding> = {};
const userA = '111111111111111111'; const userB = '222222222222222222';
function saveBindings() { writeFileSync(process.env.INTENTMAIL_DISCORD_BINDINGS_FILE!, JSON.stringify({ users }), { mode: 0o600 }); }
function bind(user: string, account = 1, caps: ('read' | 'draft' | 'ai' | 'send')[] = ['read'], notifications = false) {
  const grant = issueAccessGrant({ label: 'Discord fixture', accountIds: [account], capabilities: caps });
  const file = join(root, `${grant.grant.id}.token`); writeAccessTokenFile(file, grant.token);
  users[user] = { accountId: account, credentialFile: file, notifications }; saveBindings(); return grant;
}
function interaction(user = userA, options: Record<string, unknown> = {}) {
  const state = {
    user: { id: user }, deferred: false, replied: false,
    options: { getSubcommand: () => options.subcommand ?? 'new', getString: (name: string) => options[name] ?? null,
      getInteger: (name: string) => options[name] ?? null, getBoolean: (name: string) => options[name] ?? null },
    deferReply: vi.fn(async (_payload: unknown) => { state.deferred = true; }),
    reply: vi.fn(async (_payload: unknown) => { state.replied = true; }),
    editReply: vi.fn(async (_payload: unknown) => undefined), followUp: vi.fn(async (_payload: unknown) => undefined),
  };
  return { value: state as unknown as ChatInputCommandInteraction, state };
}
function buttonInteraction(user: string, customId: string) {
  const state = {
    user: { id: user }, customId, deferred: false, replied: false,
    reply: vi.fn(async (_payload: unknown) => { state.replied = true; }),
  };
  return { value: state as unknown as ButtonInteraction, state };
}
function expectNoComponents(request: ReturnType<typeof interaction>): void {
  for (const calls of [request.state.reply.mock.calls, request.state.editReply.mock.calls]) {
    for (const [payload] of calls) expect(payload).not.toHaveProperty('components');
  }
}
beforeAll(async () => {
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected network'); }));
  await initDatabase(); runMigrations();
  getDatabase().exec(`INSERT INTO accounts(id,provider,backend,email) VALUES
    (1,'imap','imap','a@example.invalid'),(2,'imap','imap','b@example.invalid');
    INSERT INTO emails(id,account_id,provider_message_id,thread_id,from_address,to_addresses,subject,body_text,snippet,date,flags,labels) VALUES
    (11,1,'a-one','shared','a@example.invalid','[{"address":"recipient@example.invalid"}]','allowed subject','allowed body','allowed snippet','2026-01-01','','["INBOX"]'),
    (21,2,'b-one','shared','b@example.invalid','[]','forbidden subject','forbidden body','forbidden snippet','2026-01-02','','["INBOX"]');`);
  for (const id of [1, 2]) writeContentPolicy(id, { externalClients: ['discord'] });
  bind(userA); bind(userB, 2);
});
afterAll(() => { closeDatabase(); vi.unstubAllGlobals(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });

describe('Discord boundaries with synthetic interactions and zero live transports', () => {
  it('rejects missing bindings, malformed/private-file violations and all direct unbound handlers before replying', async () => {
    for (const handler of [executeInboxCommand, executeReadCommand, executeSearchCommand, executeComposeCommand]) {
      const request = interaction('999999999999999999');
      await expect(handler(request.value, new MockEmailConnector())).rejects.toThrow('Access denied');
      expect(request.state.deferReply).not.toHaveBeenCalled(); expect(request.state.reply).not.toHaveBeenCalled();
    }
    const path = process.env.INTENTMAIL_DISCORD_BINDINGS_FILE!;
    chmodSync(path, 0o644); expect(() => readDiscordBindings()).toThrow('Access denied'); chmodSync(path, 0o600);
    writeFileSync(path, JSON.stringify({ users: { invalid: users[userA] } })); expect(() => readDiscordBindings()).toThrow();
    delete process.env.INTENTMAIL_DISCORD_BINDINGS_FILE;
    expect(() => readDiscordBindings()).toThrow(); process.env.INTENTMAIL_DISCORD_BINDINGS_FILE = path; saveBindings();
  });
  it('checks disclosure before fetching content and before retained callbacks can reply', async () => {
    writeContentPolicy(1, {}); const denied = interaction();
    try {
      await expect(executeInboxCommand(denied.value)).rejects.toThrow('disclosure');
      expect(denied.state.deferReply).not.toHaveBeenCalled(); expect(denied.state.editReply).not.toHaveBeenCalled();
    } finally { writeContentPolicy(1, { externalClients: ['discord'] }); }
    const request = interaction();
    try {
      await expect(withDiscordInteraction(request.value, [], async guarded => {
        getDatabase().prepare('UPDATE account_content_policy SET policy=? WHERE account_id=1').run('{}');
        await guarded.reply('SYNTHETIC_MUST_NOT_ESCAPE');
      })).rejects.toThrow('disclosure');
      expect(request.state.reply).not.toHaveBeenCalled();
    } finally { writeContentPolicy(1, { externalClients: ['discord'] }); }
  });
  it('scopes inbox, keyword, message and shared-thread replies and never marks a read-only message read', async () => {
    for (const [handler, opts] of [[executeInboxCommand, {}], [executeSearchCommand, { subcommand: 'keyword', query: 'subject' }],
      [executeReadCommand, { id: '11' }], [executeReadCommand, { id: 'shared', thread: true }]] as const) {
      const request = interaction(userA, opts);
      await handler(request.value, new MockEmailConnector());
      expect(request.state.deferReply).toHaveBeenCalledWith(expect.objectContaining({ flags: MessageFlags.Ephemeral }));
      const output = JSON.stringify(request.state.editReply.mock.calls);
      expect(output).toContain('allowed'); expect(output).not.toContain('forbidden');
      expect(request.state.editReply.mock.calls[0][0]).toMatchObject({ allowedMentions: { parse: [] } });
      expectNoComponents(request);
      if (handler === executeReadCommand && 'id' in opts && opts.id === '11') {
        expect(output).toContain('Discord send, archive, star, and delete controls are unavailable');
      }
    }
    expect(getDatabase().prepare('SELECT flags FROM emails WHERE id=11').get()).toEqual({ flags: '' });
    const other = interaction(userB, { id: '21' }); await executeReadCommand(other.value);
    expect(JSON.stringify(other.state.editReply.mock.calls)).toContain('forbidden body');
    for (const id of ['21', '999']) {
      const request = interaction(userA, { id }); await executeReadCommand(request.value);
      const output = JSON.stringify(request.state.editReply.mock.calls);
      expect(output).toContain('Request failed'); expect(output).not.toContain('forbidden');
    }
  });
  it('removes rendered controls and retires stale or foreign component IDs ephemerally', async () => {
    const addInboxFixture = getDatabase().prepare(`INSERT INTO emails
      (id,account_id,provider_message_id,thread_id,from_address,to_addresses,subject,body_text,snippet,date,flags,labels)
      VALUES(?,1,?,'inbox-fixture','a@example.invalid','[]',?,'fixture body','fixture snippet',?,'','["INBOX"]')`);
    for (let id = 101; id <= 110; id++) addInboxFixture.run(id, `a-${id}`, `fixture-${id}`, `2026-02-${String(id - 100).padStart(2, '0')}`);
    const firstPage = interaction(userA);
    await executeInboxCommand(firstPage.value);
    expectNoComponents(firstPage);
    const firstEmbed = (firstPage.state.editReply.mock.calls[0][0] as { embeds: Array<{ toJSON(): { fields?: Array<{ name: string; value: string }> } }> }).embeds[0].toJSON();
    const nextPage = firstEmbed.fields?.find(field => field.name === 'Next page')?.value;
    expect(nextPage).toMatch(/^\/inbox cursor:/);
    const cursorPage = interaction(userA, { cursor: nextPage!.slice('/inbox cursor:'.length) });
    await executeInboxCommand(cursorPage.value);
    expectNoComponents(cursorPage);
    const cursorOutput = JSON.stringify(cursorPage.state.editReply.mock.calls);
    expect(cursorOutput).toContain('ID: 11');
    expect(cursorOutput).not.toContain('forbidden');

    bind(userA, 1, ['read', 'ai']);
    semantic.search.mockResolvedValueOnce({ results: [{
      email: { id: '11', from: { name: 'Allowed Sender', address: 'a@example.invalid' }, subject: 'allowed subject', date: '2026-01-01' },
      snippet: 'allowed snippet', relevanceScore: 0.9,
    }] });
    const semanticRequest = interaction(userA, { subcommand: 'semantic', query: 'fixture' });
    await executeSearchCommand(semanticRequest.value);
    expectNoComponents(semanticRequest);
    expect(JSON.stringify(semanticRequest.state.editReply.mock.calls)).toContain('Run /search');

    const staleForeign = buttonInteraction(userB, 'delete_11');
    await handleUnavailableDiscordControl(staleForeign.value);
    expect(staleForeign.state.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining('expired or unavailable'), flags: MessageFlags.Ephemeral,
    }));
    const grant = bind(userA, 1, ['read', 'draft', 'send']);
    revokeAccessGrant(grant.grant.id);
    const staleRevoked = buttonInteraction(userA, 'compose_send');
    await handleUnavailableDiscordControl(staleRevoked.value);
    expect(staleRevoked.state.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: 'This control is unavailable.', flags: MessageFlags.Ephemeral,
    }));
    bind(userA);
  });
  it('requires separate draft/AI grants, isolates draft helpers, and rejects direct or cross-principal send calls', async () => {
    const readOnly = interaction(); await expect(executeComposeCommand(readOnly.value)).rejects.toThrow('Access denied');
    const semantic = interaction(userA, { subcommand: 'semantic', query: 'project' });
    await expect(executeSearchCommand(semantic.value)).rejects.toThrow('Access denied');
    bind(userA, 1, ['read', 'draft']);
    const aiRequest = interaction(userA, { subcommand: 'ai', prompt: 'synthetic' });
    await expect(executeComposeCommand(aiRequest.value)).rejects.toThrow('Access denied'); expect(ai.generate).not.toHaveBeenCalled();
    const draftRequest = interaction(userA, { to: 'recipient@example.invalid', subject: 'fixture draft' });
    await executeComposeCommand(draftRequest.value);
    expectNoComponents(draftRequest);
    expect(JSON.stringify(draftRequest.state.reply.mock.calls)).toContain('Discord sending is unavailable');
    expect(() => getUserDraft(userA)).toThrow('Access denied');
    await withDiscordUser(userA, ['draft'], async () => {
      expect(getUserDraft(userA)?.subject).toBe('fixture draft');
      expect(() => getUserDraft(userB)).toThrow('Access denied');
      const draft = getUserDraft(userA)!; draft.subject = 'mutated';
      expect(getUserDraft(userA)?.subject).toBe('fixture draft');
      updateUserDraft(userA, { body: 'updated synthetic body' }); expect(getUserDraft(userA)?.body).toBe('updated synthetic body');
      const fake = new MockEmailConnector(); const send = vi.spyOn(fake, 'send');
      await expect(sendUserDraft(userA, fake)).rejects.toThrow('Access denied'); expect(send).not.toHaveBeenCalled();
      clearUserDraft(userA); expect(getUserDraft(userA)).toBeUndefined();
    });
    bind(userA, 1, ['read', 'draft', 'send']);
    await executeComposeCommand(interaction(userA, { to: 'recipient@example.invalid', subject: 'bound draft' }).value);
    await withDiscordUser(userA, ['draft', 'send'], async () => {
      const injected = new MockEmailConnector(); const send = vi.spyOn(injected, 'send');
      updateUserDraft(userA, { body: 'synthetic send boundary fixture' });
      const bodyBeforeSend = getUserDraft(userA)?.body;
      // Discord sending stays unavailable until durable reviewed-draft/outbox support exists.
      await expect(sendUserDraft(userA, injected)).rejects.toThrow('Discord sending is unavailable');
      expect(send).not.toHaveBeenCalled(); expect(getUserDraft(userA)).toMatchObject({ subject: 'bound draft', body: bodyBeforeSend });
      clearUserDraft(userA);
    });
    bind(userA);
  });
  it('rechecks revocation, expiry, binding removal and credential rotation immediately before outbound content', async () => {
    for (const invalidate of ['revoke', 'expire', 'unbind', 'rotate'] as const) {
      const grant = bind(userA); const request = interaction();
      await expect(withDiscordInteraction(request.value, [], async guarded => {
        if (invalidate === 'revoke') revokeAccessGrant(grant.grant.id);
        if (invalidate === 'expire') getDatabase().prepare('UPDATE access_grants SET created_at=0,expires_at=1 WHERE id=?').run(grant.grant.id);
        if (invalidate === 'unbind') { delete users[userA]; saveBindings(); }
        if (invalidate === 'rotate') {
          const rotated = issueAccessGrant({ label: 'rotated fixture', accountIds: [1] });
          writeFileSync(users[userA].credentialFile, `${rotated.token}\n`);
        }
        await guarded.reply('must not escape');
      })).rejects.toThrow('Access denied');
      expect(request.state.reply).not.toHaveBeenCalled();
    }
    bind(userA);
  });
  it('suppresses an AI draft if authorization is revoked while awaiting the model', async () => {
    const grant = bind(userA, 1, ['read', 'draft', 'ai']);
    ai.generate.mockImplementationOnce(async () => { revokeAccessGrant(grant.grant.id); return { body: 'must not escape', suggestedSubject: 'generated' }; });
    const request = interaction(userA, { subcommand: 'ai', prompt: 'synthetic' });
    await expect(executeComposeCommand(request.value)).rejects.toThrow('Access denied');
    expect(request.state.editReply).not.toHaveBeenCalled(); bind(userA);
  });
  it('requires notification opt-in and renders only the bound archive message, ignoring spoofed event content', async () => {
    const send = vi.fn(async (_payload: unknown) => undefined); const createDM = vi.fn(async () => ({ send }));
    const fetch = vi.fn(async () => ({ createDM }));
    const manager = new NotificationManager({ users: { fetch } } as unknown as Client);
    await expect(manager.registerUser(userA)).rejects.toThrow('Access denied'); expect(fetch).not.toHaveBeenCalled();
    const grant = bind(userA, 1, ['read'], true); await manager.registerUser(userA);
    const payload = { id: '11', from: { email: 'spoof@example.invalid' }, subject: 'spoofed', snippet: 'spoofed', date: new Date(), accountEmail: 'spoofed' };
    expect(await manager.notify(userA, payload)).toBe(true);
    expect(JSON.stringify(send.mock.calls)).toContain('allowed subject'); expect(JSON.stringify(send.mock.calls)).not.toContain('spoof');
    expect(send.mock.calls[0][0]).toMatchObject({ allowedMentions: { parse: [] } });
    expect(await manager.notify(userA, { ...payload, id: '21' })).toBe(false); expect(send).toHaveBeenCalledTimes(1);
    const second = new NotificationManager({ users: { fetch } } as unknown as Client);
    expect(await second.notify(userA, payload)).toBe(false);
    await withDiscordUser(userA, [], async () => { manager.updatePreferences(userA, { enabled: false }); expect(manager.getPreferences(userA)?.enabled).toBe(false); });
    expect(await manager.notify(userA, payload)).toBe(false);
    revokeAccessGrant(grant.grant.id); expect(await manager.notify(userA, payload)).toBe(false); expect(send).toHaveBeenCalledTimes(1);
    bind(userA);
  });
  it('stops notification setup after revocation between Discord lookups', async () => {
    const grant = bind(userA, 1, ['read'], true); const createDM = vi.fn();
    const fetch = vi.fn(async () => { revokeAccessGrant(grant.grant.id); return { createDM }; });
    const manager = new NotificationManager({ users: { fetch } } as unknown as Client);
    await expect(manager.registerUser(userA)).rejects.toThrow('Access denied'); expect(createDM).not.toHaveBeenCalled(); bind(userA);
  });
});
