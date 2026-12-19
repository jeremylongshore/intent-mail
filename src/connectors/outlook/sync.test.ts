import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { GraphMessage, GraphMailFolder } from './client.js';
const root = mkdtempSync(join(tmpdir(), 'intentmail-graph-sync-'));
const mask = process.umask(); process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db'); process.env.INTENTMAIL_MASTER_KEY = 'c'.repeat(64);
const { resumeAccountSync } = await import('../../sync/schedule.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../../storage/database.js');
const { listSyncFailures, retrySyncItem } = await import('../../sync/quarantine.js');
const { runMigrations } = await import('../../storage/migrations.js');
const { accountHealth } = await import('../../sync/health.js');
const { createAccount, getAccountById } = await import('../../storage/services/account-storage.js');
const { upsertEmail, getEmailByProviderMessageId } = await import('../../storage/services/email-storage.js');
const { createAttachment, getAttachmentsByEmailId } = await import('../../storage/services/attachment-storage.js');
const { listSourceArchives, readOriginal, readPreservedAttachment, captureOriginal, captureArchivePart, commitSourceArchive } = await import('../../storage/services/source-archive.js');
const { getFolderCursor, listFolders, listMessageSources, upsertFolder, upsertMessageSource } = await import('../../storage/services/folder-state.js');
const { readGraphJob } = await import('../../storage/services/graph-state.js');
const { initSyncMetricsTable } = await import('../../storage/services/sync-metrics.js');
const { issueAccessGrant, withAccessToken, withAccount, revokeAccessGrant } = await import('../../security/access.js');
const { approveFixtureAccount } = await import('../../../tests/helpers/account-permissions.js');
const { EmailProvider } = await import('../../types/account.js');
const { OutlookOAuth } = await import('./oauth.js');
const { OutlookClient, validateGraphLink } = await import('./client.js');
const { OutlookSync } = await import('./sync.js');
const { recoverGraphCollision, readGraphRecovery } = await import('./recovery.js');
const { getMessageGroup } = await import('../../storage/services/message-groups.js');
const { allTools } = await import('../../mcp/registry.js');
const { pollOutlookAccounts } = await import('../../sync/sync-daemon.js');
const BASE = 'https://graph.microsoft.com/v1.0/me';
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const terminal = (folder: string) => `${BASE}/mailfolders('${encodeURIComponent(folder)}')/messages/delta?$deltatoken=opaque%2B%2F`;
function message(id: string, folderId = 'inbox'): GraphMessage {
  return { id, parentFolderId: folderId, conversationId: 'thread-' + id, subject: 'Synthetic ' + id, bodyPreview: 'synthetic',
    body: { contentType: 'text', content: 'synthetic body' }, from: { emailAddress: { address: 'sender@example.invalid' } }, toRecipients: [],
    receivedDateTime: '2026-12-08T00:00:00Z', sentDateTime: '2026-12-07T23:59:00Z', hasAttachments: false, isRead: false, isDraft: false, categories: [] };
}
type Hook = (path: string, url: URL, init: RequestInit) => Promise<Response | undefined>;
let sequence = 0;
const handlers = new Map<string, (url: URL, init: RequestInit) => Promise<Response>>();
function fixture(initial: GraphMessage[] = [], folders: Array<GraphMailFolder> = [{ id: 'inbox', displayName: 'Inbox' }], retries = 0) {
  const accessToken = 'synthetic-' + ++sequence;
  const credentials = { accessToken, refreshToken: 'synthetic-refresh', expiresAt: '2099-01-01T00:00:00Z' };
  const account = createAccount({ provider: EmailProvider.OUTLOOK, email: `graph-${sequence}@example.invalid`, tokens: credentials });
  approveFixtureAccount(account.id, 'archive');
  const grant = issueAccessGrant({ label: 'read-only graph collector', accountIds: [account.id], capabilities: ['read', 'sync'] });
  const state = {
    messages: new Map(initial.map(m => [m.id, structuredClone(m)])), folders: new Map(folders.map(f => [f.id, f])),
    attachments: new Map<string, Array<{ id: string; name: string; contentType: string; size: number; isInline: boolean; '@odata.type'?: string }>>(),
    originals: new Map<string, Buffer>(), parts: new Map<string, Buffer>(),
    translations: new Map<string, string>(), calls: [] as Array<{ url: string; path: string; method: string; body?: string }>, hook: undefined as Hook | undefined,
  };
  handlers.set(accessToken, async (url, init) => {
    const path = url.pathname.replace(/mailfolders\('([^']+)'\)/i, 'mailFolders/$1').split('/').map(decodeURIComponent).join('/');
    const method = init.method ?? 'GET'; const headers = new Headers(init.headers);
    expect(headers.get('prefer')).toContain('IdType="ImmutableId"'); expect(init.redirect).toBe('error');
    state.calls.push({ url: url.href, path, method, body: init.body as string | undefined });
    // The only POST allowed by the fixture is Microsoft's non-mutating ID conversion.
    if (method !== 'GET') expect([method, path]).toEqual(['POST', '/v1.0/me/translateExchangeIds']);
    const override = await state.hook?.(path, url, init); if (override) return override;
    if (path === '/v1.0/me/translateExchangeIds') {
      const body = JSON.parse(init.body as string); expect(body.sourceIdType).toBe('restId'); expect(body.targetIdType).toBe('restImmutableEntryId');
      return reply(200, { value: body.inputIds.map((sourceId: string) => ({ sourceId, targetId: state.translations.get(sourceId) ?? `immutable-${sourceId}` })) });
    }
    if (path === '/v1.0/me/mailFolders' || /\/childFolders$/.test(path)) {
      expect(url.searchParams.get('includeHiddenFolders')).toBe('true');
      const parent = path.match(/\/mailFolders\/([^/]+)\/childFolders$/)?.[1];
      const all = [...state.folders.values()].filter(f => (f.parentFolderId ?? undefined) === parent);
      return reply(200, { value: all.map(f => ({ ...f, childFolderCount: [...state.folders.values()].filter(child => child.parentFolderId === f.id).length })) });
    }
    const folder = path.match(/\/mailFolders\/([^/]+)\/messages\/delta$/i)?.[1];
    if (folder) {
      if (!state.folders.has(folder)) return reply(404, { error: { code: 'ErrorItemNotFound' } });
      return reply(200, { value: [...state.messages.values()].filter(m => m.parentFolderId === folder).map(m => ({ id: m.id })), '@odata.deltaLink': terminal(folder) });
    }
    const attachments = path.match(/\/messages\/([^/]+)\/attachments$/)?.[1];
    if (attachments) {
      expect(url.searchParams.get('$select')).not.toContain('contentBytes');
      return reply(200, { value: state.attachments.get(attachments) ?? [] });
    }
    const raw = path.match(/\/messages\/([^/]+)(?:\/attachments\/([^/]+))?\/\$value$/);
    if (raw) {
      if (!state.messages.has(raw[1])) return reply(404, { error: { code: 'ErrorItemNotFound' } });
      const content = raw[2] ? state.parts.get(`${raw[1]}:${raw[2]}`) ?? Buffer.alloc(state.attachments.get(raw[1])?.find(a => a.id === raw[2])?.size ?? 0) :
        state.originals.get(raw[1]) ?? Buffer.from(`Subject: Synthetic ${raw[1]}\r\n\r\nsynthetic body`);
      return new Response(new Uint8Array(content), { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(content.length) } });
    }
    const id = path.match(/\/messages\/([^/]+)$/)?.[1];
    if (id) return state.messages.has(id) ? reply(200, state.messages.get(id)) : reply(404, { error: { code: 'ErrorItemNotFound' } });
    throw new Error('Unexpected Graph endpoint: ' + path);
  });
  const oauth = new OutlookOAuth({ clientId: 'synthetic', clientSecret: 'synthetic', redirectUri: 'http://localhost/cb', tenantId: 'common' }); oauth.setCredentials(credentials);
  const client = new OutlookClient(oauth, { retryPolicy: { maxRetries: retries, baseDelayMs: 0, maxDelayMs: 0, retryableStatuses: new Set([503]) } });
  const scoped = <T>(fn: () => Promise<T>) => withAccessToken(grant.token, () => withAccount(account.id, fn));
  const run = (options?: Parameters<InstanceType<typeof OutlookSync>['run']>[0]) => scoped(() => new OutlookSync(client, account.id).run(options));
  const finish = async (options?: Parameters<typeof run>[0]) => { for (let i = 0; i < 40; i++) { const result = await run(options); if (result.caughtUp) return result; } throw new Error('Fixture did not catch up'); };
  return { account, state, client, grant, scoped, run, finish, job: () => readGraphJob(account.id)!, cursor: (id = 'inbox') => getFolderCursor(account.id, id),
    email: (id: string) => getEmailByProviderMessageId(account.id, id) };
}
async function collisionFixture(count = 2) {
  const f = fixture([message('same')]);
  f.state.attachments.set('same', [{ id: 'same-att', name: 'fixture.bin', contentType: 'application/octet-stream', size: 3, isInline: false }]);
  upsertFolder({ accountId: f.account.id, folderId: 'inbox', displayName: 'Inbox', selected: true });
  const rows = [];
  for (let index = 0; index < count; index++) {
    const source = `old-${index}`;
    const email = upsertEmail({ accountId: f.account.id, providerMessageId: source, from: { address: 'sender@example.invalid' }, to: [],
      subject: source, bodyText: `Historical body ${index}`, date: '2026-12-07T00:00:00Z' });
    const attachment = createAttachment({ emailId: email.id, providerAttachmentId: `att-${index}`, filename: 'fixture.bin', mimeType: 'application/octet-stream', sizeBytes: 3, localPath: join(root, `cache-${email.id}`) });
    const original = Buffer.from(`Subject: ${source}\r\n\r\noriginal ${index}`);
    const part = Buffer.from([index, 0, 255]);
    writeFileSync(attachment.localPath!, part, { mode: 0o600 });
    const sourceId = await captureOriginal({ accountId: f.account.id, folderId: 'inbox', epoch: 'legacy', remoteId: source }, [original]);
    await captureArchivePart(f.account.id, sourceId, `att-${index}`, [part]);
    getDatabase().transaction(() => commitSourceArchive(f.account.id, sourceId, email.id))();
    upsertMessageSource({ accountId: f.account.id, emailId: email.id, folderId: 'inbox', epoch: 'legacy', remoteId: source, present: true });
    f.state.translations.set(source, 'same'); f.state.translations.set(`att-${index}`, 'same-att');
    rows.push({ email, attachment, original, part, sourceId });
  }
  await expect(f.run()).rejects.toThrow('LEGACY_ID_CONFLICT'); resumeAccountSync(f.account.id);
  const input = { emailIds: rows.map(r => r.email.id), canonicalEmailId: rows[0].email.id };
  const recover = (expectedPlanHash?: string) => f.scoped(() => recoverGraphCollision(f.account.id, input, async () => f.client, expectedPlanHash));
  return { ...f, rows, input, recover };
}
beforeAll(async () => {
  for (const name of ['OUTLOOK_CLIENT_ID', 'OUTLOOK_CLIENT_SECRET']) vi.stubEnv(name, 'synthetic');
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input); expect(url.origin).toBe('https://graph.microsoft.com');
    const token = new Headers(init.headers).get('authorization')?.replace(/^Bearer /, '');
    const handler = handlers.get(token ?? ''); if (!handler) throw new Error('Unexpected fixture credential'); return handler(url, init);
  }));
  await initDatabase(); runMigrations(); initSyncMetricsTable();
});
afterAll(() => { closeDatabase(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });

it('advances current-cycle coverage on repeated deltas while bounded turns stay partial', async () => {
  const f = fixture([message('cycle-one'), message('cycle-two')]); await f.finish();
  const first = f.job().state.cycle;
  expect(accountHealth(f.account.id).coverage.state).toBe('complete');
  const ids = listSourceArchives(f.account.id).items.map(s => s.id);
  const turn = await f.run({ maxMessages: 1 }); expect(turn.caughtUp).toBe(false);
  expect(f.job().state.cycle).not.toBe(first);
  expect(accountHealth(f.account.id).coverage.state).toBe('partial');
  await f.finish();
  expect(f.cursor()!.cursor).toMatchObject({ cycle: f.job().state.cycle, phase: 'delta' });
  expect(accountHealth(f.account.id).coverage.state).toBe('complete');
  expect(listSourceArchives(f.account.id).items.map(s => s.id)).toEqual(ids);
  const second = f.job().state.cycle;
  await f.finish(); expect(f.job().state.cycle).not.toBe(second);
  expect(accountHealth(f.account.id).coverage.state).toBe('complete');
  expect(listSourceArchives(f.account.id).items.map(s => s.id)).toEqual(ids);
});

describe('folder-scoped Graph archive qualification', () => {
  it('purges a historical copy, redacts its recovery evidence and continues collecting the retained canonical copy', async () => {
    const { purgeFixtureArchive } = await import('../../../tests/helpers/archive-purge.js');
    const f = await collisionFixture(); const preview = await f.recover(); await f.recover(preview.planHash);
    const historical = f.rows[1].email.id, canonical = f.rows[0].email.id;
    const purge = await purgeFixtureArchive(f.account.id, { emailIds: [historical] });
    const evidence = readGraphRecovery(f.account.id, preview.planHash);
    expect(evidence).toMatchObject({ evidenceState: 'redacted', redactedByPurge: purge.id, purgedEmailIds: [historical], copies: [{ emailId: canonical }] });
    expect(evidence.aliases.every(a => a.emailId !== historical)).toBe(true);
    expect(JSON.stringify(evidence.sources)).not.toContain('old-1');
    await f.finish(); expect(f.email('same')?.id).toBe(canonical); expect(f.email('old-1')).toBeNull();
    expect(f.state.calls.some(c => c.path === '/v1.0/me/messages/same')).toBe(true);
    const db = getDatabase(); db.prepare('UPDATE graph_recovery_events SET evidence_json=json_set(evidence_json,\'$.immutableId\',\'tampered\') WHERE account_id=?').run(f.account.id);
    expect(() => readGraphRecovery(f.account.id, preview.planHash)).toThrow('Selected Outlook copies cannot be recovered together');
  });
  it('keeps a purged immutable ID excluded across folder moves and cursor recovery without provider writes', async () => {
    const { purgeFixtureArchive } = await import('../../../tests/helpers/archive-purge.js');
    const f = fixture([message('purged'), message('retained')], [{ id: 'inbox', displayName: 'Inbox' }, { id: 'sent', displayName: 'Sent' }]);
    await f.finish(); const email = getEmailByProviderMessageId(f.account.id, 'purged')!; const count = f.state.calls.length;
    await purgeFixtureArchive(f.account.id, { emailIds: [email.id] });
    expect(f.state.calls).toHaveLength(count); expect(f.state.messages.has('purged')).toBe(true);
    f.state.messages.get('purged')!.parentFolderId = 'sent';
    getDatabase().prepare('DELETE FROM sync_cursors WHERE account_id=?').run(f.account.id);
    await f.finish();
    expect(getEmailByProviderMessageId(f.account.id, 'purged')).toBeNull();
    expect(getEmailByProviderMessageId(f.account.id, 'retained')).not.toBeNull();
    expect(f.state.calls.slice(count).some(c => c.path.includes('/messages/purged'))).toBe(false);
    expect(listSourceArchives(f.account.id).items.map(s => s.remoteId)).toEqual(['retained']);
    expect(listSyncFailures(f.account.id).items).toEqual([]);
  });
  it('previews and explicitly recovers a collision without losing either archive or cached attachment', async () => {
    const f = await collisionFixture(); const db = getDatabase(); const revision = f.job().revision;
    const plan = await f.recover(); expect(plan).toMatchObject({ applied: false, canonicalEmailId: f.rows[0].email.id });
    expect(f.job().revision).toBe(revision); expect(f.email('same')).toBeNull();
    expect(await f.recover(plan.planHash)).toMatchObject({ applied: true, planHash: plan.planHash });
    expect(f.job().state.migrationAfter).toBe(0);
    expect(f.email('same')?.id).toBe(f.rows[0].email.id);
    expect(f.email('old-1')).toMatchObject({ id: f.rows[1].email.id, bodyText: 'Historical body 1' });
    expect(readPreservedAttachment(f.rows[0].email.id, 'same-att')).toEqual(f.rows[0].part);
    expect(listMessageSources(f.account.id, f.rows[1].email.id)).toMatchObject([{ epoch: 'legacy', remoteId: 'old-1', present: false }]);
    const row = db.prepare('SELECT * FROM graph_historical_copies WHERE account_id=?').get(f.account.id) as { evidence_json: string; plan_hash: string };
    expect(row.plan_hash).toBe(plan.planHash);
    expect(JSON.parse(row.evidence_json)).toMatchObject({ sources: [{ present: 1 }], mappings: [{ source: 'old-1', target: 'same' }, { source: 'att-1', target: 'same-att' }] });
    const translations = f.state.calls.filter(c => c.path.endsWith('/translateExchangeIds')).length;
    closeDatabase(); await initDatabase(); await f.finish({ maxMessages: 1 });
    expect(f.state.calls.filter(c => c.path.endsWith('/translateExchangeIds'))).toHaveLength(translations);
    expect(f.email('same')?.id).toBe(f.rows[0].email.id);
    expect(f.email('old-1')?.bodyText).toBe('Historical body 1');
    expect(getAttachmentsByEmailId(f.rows[0].email.id)[0]).toMatchObject({ id: f.rows[0].attachment.id, providerAttachmentId: 'same-att', localPath: f.rows[0].attachment.localPath });
    expect(getAttachmentsByEmailId(f.rows[1].email.id)[0]).toMatchObject({ id: f.rows[1].attachment.id, providerAttachmentId: 'att-1', localPath: f.rows[1].attachment.localPath });
    expect(readPreservedAttachment(f.rows[1].email.id, 'att-1')).toEqual(f.rows[1].part);
    for (const old of f.rows) {
      expect(readOriginal(f.account.id, old.sourceId)).toEqual(old.original);
      expect(readFileSync(old.attachment.localPath!)).toEqual(old.part);
    }
    expect(f.state.calls.filter(c => /\/messages\/old-1(?:\/|$)/.test(c.path))).toHaveLength(0);
    const group = await f.scoped(async () => getMessageGroup(f.rows[1].email.id, 'duplicates'));
    expect(group.members[0]).toMatchObject({ graphRecovery: { canonicalEmailId: f.rows[0].email.id, immutableId: 'same', planHash: plan.planHash } });
  });
  it('blocks historical provider reads and writes at the retained client request boundary', async () => {
    const f = await collisionFixture(); const plan = await f.recover(); await f.recover(plan.planHash);
    const before = f.state.calls.length;
    for (const operation of [() => f.client.getMessage('old-1'), () => f.client.listAttachments('old-1'),
      () => f.client.getMessage('old-0'),
      () => f.client.getAttachment('old-1', 'att-1'), () => f.client.deleteMessage('old-1'),
      () => f.client.setRead('old-1', true), () => f.client.moveMessage('old-1', 'archive'),
      () => f.client.consumeMessageSource('old-1', async () => undefined)]) {
      await expect(operation()).rejects.toMatchObject({ code: 'GRAPH_HISTORICAL_COPY' });
    }
    expect(f.state.calls).toHaveLength(before);
    expect(() => f.client.bindArchiveAccount(f.account.id + 1)).toThrow();
    expect(() => getDatabase().prepare('DELETE FROM emails WHERE id=?').run(f.rows[0].email.id)).toThrow('FOREIGN KEY');
  });
  it('handles collisions across earlier migration pages and later additional copies', async () => {
    const f = await collisionFixture(3);
    // Migrate only the first row, leaving the next two to collide on a later page.
    await f.run({ maxPages: 1, maxMessages: 1 }); expect(f.email('same')?.id).toBe(f.rows[0].email.id);
    const first = { emailIds: f.input.emailIds.slice(0, 2), canonicalEmailId: f.input.canonicalEmailId };
    const recover = (input: typeof first, hash?: string) => f.scoped(() => recoverGraphCollision(f.account.id, input, async () => f.client, hash));
    const plan = await recover(first); await recover(first, plan.planHash);
    const next = { ...first, emailIds: [f.rows[0].email.id, f.rows[2].email.id] };
    const second = await recover(next); await recover(next, second.planHash);
    await f.finish({ maxMessages: 1 });
    expect(getDatabase().prepare('SELECT COUNT(*) n FROM graph_historical_copies WHERE account_id=?').get(f.account.id)).toEqual({ n: 2 });
    expect(f.rows.slice(1).map(r => f.email(r.email.providerMessageId)?.id)).toEqual(f.rows.slice(1).map(r => r.email.id));
  });
  it('rejects stale previews and changed provider evidence without partial recovery', async () => {
    const f = await collisionFixture(); const plan = await f.recover();
    getDatabase().prepare('UPDATE attachments SET local_path=? WHERE id=?').run(join(root, 'changed-cache'), f.rows[1].attachment.id);
    await expect(f.recover(plan.planHash)).rejects.toMatchObject({ code: 'GRAPH_RECOVERY_STALE' });
    const next = await f.recover(); f.state.translations.set('old-1', 'other');
    await expect(f.recover(next.planHash)).rejects.toMatchObject({ code: 'GRAPH_RECOVERY_INVALID' });
    expect(f.email('same')).toBeNull(); expect(f.job().state.migrationAfter).toBe(0);
    expect(getDatabase().prepare('SELECT COUNT(*) n FROM graph_historical_copies WHERE account_id=?').get(f.account.id)).toEqual({ n: 0 });
  });
  it('fences stale asynchronous reads and lease expiry at the recovery transaction boundary', async () => {
    const f = await collisionFixture(); const db = getDatabase(); const plan = await f.recover();
    f.state.hook = async path => { if (path.endsWith('/translateExchangeIds')) db.prepare('UPDATE emails SET subject=? WHERE id=?').run('Concurrent edit', f.rows[1].email.id); return undefined; };
    await expect(f.recover(plan.planHash)).rejects.toMatchObject({ code: 'GRAPH_RECOVERY_STALE' });
    f.state.hook = undefined; const next = await f.recover(); const revision = f.job().revision;
    db.exec(`CREATE TRIGGER expire_graph_recovery AFTER INSERT ON graph_historical_copies BEGIN UPDATE sync_schedule SET expires_at=0 WHERE account_id=NEW.account_id; END;`);
    try { await expect(f.recover(next.planHash)).rejects.toMatchObject({ code: 'SYNC_LEASE_LOST' }); }
    finally { db.exec('DROP TRIGGER expire_graph_recovery'); }
    expect(f.job().revision).toBe(revision); expect(f.email('same')).toBeNull();
    expect(listMessageSources(f.account.id, f.rows[1].email.id)[0].present).toBe(true);
    expect(db.prepare('SELECT COUNT(*) n FROM graph_historical_copies WHERE account_id=?').get(f.account.id)).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) n FROM graph_recovery_events WHERE account_id=?').get(f.account.id)).toEqual({ n: 0 });
  });
  it('rejects forbidden selections before loading credentials or admitting a lease', async () => {
    const f = await collisionFixture(); const other = await collisionFixture(); const source = vi.fn(async () => f.client);
    const before = getDatabase().prepare('SELECT epoch FROM sync_schedule WHERE account_id=?').get(f.account.id);
    await expect(f.scoped(() => recoverGraphCollision(f.account.id, { ...f.input, emailIds: [f.rows[0].email.id, other.rows[1].email.id] }, source))).rejects.toThrow('Access denied');
    expect(source).not.toHaveBeenCalled(); expect(getDatabase().prepare('SELECT epoch FROM sync_schedule WHERE account_id=?').get(f.account.id)).toEqual(before);
    const tool = allTools.find(t => t.definition.name === 'mail_graph_recovery')!;
    await expect(f.scoped(() => tool.handler({ ...f.input, canonicalEmailId: other.rows[0].email.id }))).rejects.toThrow('Access denied');
  });
  it('rejects incomplete or duplicate translations and revocation while the provider responds', async () => {
    const f = await collisionFixture(); const revision = f.job().revision;
    f.state.hook = async path => path.endsWith('/translateExchangeIds') ? reply(200, { value: [] }) : undefined;
    await expect(f.recover()).rejects.toMatchObject({ code: 'GRAPH_RECOVERY_INVALID' });
    f.state.hook = async path => path.endsWith('/translateExchangeIds') ? reply(200, { value: [
      { sourceId: 'old-0', targetId: 'same' }, { sourceId: 'old-0', targetId: 'same' },
    ] }) : undefined;
    await expect(f.recover()).rejects.toMatchObject({ code: 'GRAPH_RECOVERY_INVALID' });
    f.state.hook = async path => { if (path.endsWith('/translateExchangeIds')) revokeAccessGrant(f.grant.grant.id); return undefined; };
    await expect(f.recover()).rejects.toThrow('Access denied');
    expect(f.job().revision).toBe(revision); expect(f.email('same')).toBeNull();
  });
  it('retains per-copy attachment aliases when historical copies share an old attachment ID', async () => {
    const f = await collisionFixture(); const db = getDatabase();
    db.prepare('UPDATE attachments SET provider_attachment_id=? WHERE id=?').run('att-0', f.rows[1].attachment.id);
    db.prepare('UPDATE archive_parts SET part_id=? WHERE source_id=?').run('att-0', f.rows[1].sourceId);
    // Choose the second row so the first archived copy owns the legacy global alias.
    f.input.canonicalEmailId = f.rows[1].email.id;
    const plan = await f.recover(); await f.recover(plan.planHash);
    expect(readPreservedAttachment(f.rows[1].email.id, 'same-att')).toEqual(f.rows[1].part);
    expect(readPreservedAttachment(f.rows[0].email.id, 'att-0')).toEqual(f.rows[0].part);
    expect(db.prepare("SELECT email_id,local_id FROM graph_recovery_aliases WHERE account_id=? AND resource_type='attachment' ORDER BY email_id")
      .all(f.account.id)).toEqual(f.rows.map(r => ({ email_id: r.email.id, local_id: r.attachment.id })));
    await f.finish(); expect(getAttachmentsByEmailId(f.rows[1].email.id)[0].id).toBe(f.rows[1].attachment.id);
  });
  it('exposes preview/apply through MCP and reads the original canonical folder identity from the CLI after restart', async () => {
    const f = await collisionFixture(); const tool = allTools.find(t => t.definition.name === 'mail_graph_recovery')!;
    const preview = JSON.parse((await f.scoped(() => tool.handler(f.input))).content[0].text);
    expect(preview.applied).toBe(false);
    const result = JSON.parse((await f.scoped(() => tool.handler({ ...f.input, expectedPlanHash: preview.planHash }))).content[0].text);
    expect(result.applied).toBe(true);
    const event = await f.scoped(async () => readGraphRecovery(f.account.id, preview.planHash));
    expect(event.sources).toMatchObject(f.rows.map(r => ({ email_id: r.email.id, epoch: 'legacy', remote_id: r.email.providerMessageId, present: 1 })));
    expect(JSON.stringify(event)).not.toContain(root);
    const other = fixture(); await expect(other.scoped(async () => readGraphRecovery(other.account.id, preview.planHash))).rejects.toMatchObject({ code: 'GRAPH_RECOVERY_INVALID' });
    const tokenFile = join(root, 'recovery-token'); writeFileSync(tokenFile, f.grant.token, { mode: 0o600 });
    const output = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', 'archive', 'graph-recovery-log', String(f.account.id), preview.planHash],
        { env: { PATH: process.env.PATH, HOME: root, INTENTMAIL_DB_PATH: join(root, 'mail.db'), INTENTMAIL_ACCESS_TOKEN_FILE: tokenFile, INTENTMAIL_MASTER_KEY: 'c'.repeat(64) }, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = ''; let stderr = ''; const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Recovery CLI timeout')); }, 20000);
      child.stdout.on('data', value => { stdout += value; }); child.stderr.on('data', value => { stderr += value; });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    });
    expect(output.code, output.stderr).toBe(0); expect(JSON.parse(output.stdout)).toEqual(event);
    const calls = f.state.calls.length;
    const local = JSON.parse((await f.scoped(() => tool.handler({ inspectPlanHash: preview.planHash }))).content[0].text);
    expect(local).toEqual(event); expect(f.state.calls).toHaveLength(calls);
  }, 30000);
  it('preserves prior failure history on successful preview and persists provider recovery throttles', async () => {
    const f = await collisionFixture(); const db = getDatabase();
    db.prepare("UPDATE sync_schedule SET failure_count=2,failure_code='FAILED',next_attempt_at=0 WHERE account_id=?").run(f.account.id);
    await f.recover();
    expect(db.prepare('SELECT failure_count,failure_code FROM sync_schedule WHERE account_id=?').get(f.account.id)).toEqual({ failure_count: 2, failure_code: 'FAILED' });
    f.state.hook = async path => path.endsWith('/translateExchangeIds') ? new Response('{}', { status: 429, headers: { 'Retry-After': '60' } }) : undefined;
    const before = Date.now(); await expect(f.recover()).rejects.toMatchObject({ status: 429 });
    const row = db.prepare('SELECT failure_code,provider_retry_after_at FROM sync_schedule WHERE account_id=?').get(f.account.id) as { failure_code: string; provider_retry_after_at: number };
    expect(row.failure_code).toBe('THROTTLED'); expect(row.provider_retry_after_at).toBeGreaterThanOrEqual(before + 60000);
    resumeAccountSync(f.account.id); const calls = f.state.calls.length;
    await expect(f.recover()).rejects.toMatchObject({ code: 'SYNC_DEFERRED' }); expect(f.state.calls).toHaveLength(calls);
  });
  it('never coerces malformed translated provider IDs into stored identities', async () => {
    const f = await collisionFixture(); const revision = f.job().revision;
    f.state.hook = async (path, _url, init) => path.endsWith('/translateExchangeIds') ? reply(200, {
      value: JSON.parse(init.body as string).inputIds.map((sourceId: string) => ({ sourceId, targetId: 123 })),
    }) : undefined;
    await expect(f.recover()).rejects.toMatchObject({ code: 'GRAPH_SYNC_INCOMPLETE' });
    resumeAccountSync(f.account.id); await expect(f.run()).rejects.toMatchObject({ code: 'GRAPH_SYNC_INCOMPLETE' });
    expect(f.job().revision).toBe(revision); expect(f.job().state.migrationAfter).toBe(0);
    expect(f.email('123')).toBeNull(); expect(f.rows.map(r => f.email(r.email.providerMessageId)?.id)).toEqual(f.input.emailIds);
  });
  it('resets pre-preservation delta jobs once and backfills their originals without duplicate mail', async () => {
    const f = fixture([message('one'), message('two')]); await f.finish();
    getDatabase().prepare('DELETE FROM archive_sources WHERE account_id=?').run(f.account.id);
    getDatabase().prepare("UPDATE graph_sync_jobs SET state_json=json_remove(state_json,'$.archiveVersion') WHERE account_id=?").run(f.account.id);
    closeDatabase(); await initDatabase();
    expect(await f.run({ maxMessages: 1, maxPages: 1 })).toMatchObject({ caughtUp: false, syncType: 'initial' });
    await f.finish({ maxMessages: 1 }); expect(listSourceArchives(f.account.id).items).toHaveLength(2);
    expect(getDatabase().prepare('SELECT COUNT(*) n FROM emails WHERE account_id=?').get(f.account.id)).toEqual({ n: 2 });
    expect(f.job().state.archiveVersion).toBe(1);
  });
  it('round-trips provider MIME, binary and item attachments and records reference attachments without fabricated bytes', async () => {
    const f = fixture([message('original')]);
    const original = Buffer.from('Subject: café\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nsynthetic café\r\n');
    const binary = Buffer.from([0, 255, 128, 13, 10]); const item = Buffer.from('Subject: nested\r\n\r\nattached message');
    f.state.originals.set('original', original);
    f.state.attachments.set('original', [
      { id: 'binary', name: '../../binary.bin', size: binary.length, contentType: 'application/octet-stream', isInline: false, '@odata.type': '#microsoft.graph.fileAttachment' },
      { id: 'item', name: 'nested.eml', size: item.length + 100, contentType: 'message/rfc822', isInline: false, '@odata.type': '#microsoft.graph.itemAttachment' },
      { id: 'ref', name: 'linked-file', size: 100, contentType: 'application/octet-stream', isInline: false, '@odata.type': '#microsoft.graph.referenceAttachment' },
    ]);
    f.state.parts.set('original:binary', binary); f.state.parts.set('original:item', item);
    await f.finish(); closeDatabase(); await initDatabase();
    const source = listSourceArchives(f.account.id).items[0];
    expect(source).toMatchObject({ provenance: 'provider-original', parseStatus: 'parsed', availability: 'available' });
    expect(readOriginal(f.account.id, source.id)).toEqual(original);
    expect(readPreservedAttachment(f.email('original')!.id, 'binary')).toEqual(binary);
    expect(readPreservedAttachment(f.email('original')!.id, 'item')).toEqual(item);
    expect(source.parts.find(p => p.partId === 'ref')).toMatchObject({ availability: 'unavailable', reason: 'REFERENCE_ATTACHMENT', sha256: null, size: null });
    expect(() => readPreservedAttachment(f.email('original')!.id, 'ref')).toThrow('BLOB_UNAVAILABLE');
    expect(f.state.calls.some(c => c.path.endsWith('/attachments/ref/$value'))).toBe(false);
    const count = f.state.calls.length;
    const result = await withAccessToken(f.grant.token, () => allTools.find(t => t.definition.name === 'mail_list_attachments')!.handler({ emailId: f.email('original')!.id }));
    expect(JSON.parse(result.content[0].text)).toMatchObject({ success: true, totalAttachments: 3 }); expect(f.state.calls).toHaveLength(count);
    await f.finish(); expect(listSourceArchives(f.account.id).items.map(s => s.id)).toEqual([source.id]);
  });
  it('preserves MIME despite invalid metadata or a failed attachment response without committing a cursor', async () => {
    const m = message('bad'); m.receivedDateTime = 'invalid'; const f = fixture([m]);
    await expect(f.run()).rejects.toThrow('INVALID_MESSAGE_DATE');
    expect(listSourceArchives(f.account.id).items[0]).toMatchObject({ parseStatus: 'failed', diagnostic: 'INVALID_MESSAGE_METADATA', availability: 'available' });
    expect(f.email('bad')).toBeNull();
    const g = fixture([message('attachment')]);
    g.state.attachments.set('attachment', [{ id: 'part', name: 'part.bin', contentType: 'application/octet-stream', size: 5, isInline: false }]);
    g.state.hook = async path => path.endsWith('/attachments/part/$value') ? new Response('abc', { headers: { 'Content-Length': '5' } }) : undefined;
    await expect(g.run()).rejects.toThrow('BLOB_TRUNCATED');
    expect(listSourceArchives(g.account.id).items[0]).toMatchObject({ parseStatus: 'failed', diagnostic: 'ATTACHMENT_CAPTURE_FAILED', availability: 'available', parts: [] });
    expect(g.email('attachment')).toBeNull();
    expect(g.cursor()?.cursor).toMatchObject({ phase: 'next', pending: { ids: ['attachment'], phase: 'delta' } });
    expect(listSyncFailures(g.account.id).items[0]).toMatchObject({ reason: 'TRUNCATED_MESSAGE' });
  });
  it('rejects truncated, empty and oversized original streams before publishing a manifest', async () => {
    for (const [content, length, code] of [['abc', '5', 'BLOB_TRUNCATED'], ['', '0', 'BLOB_TRUNCATED'], ['abc', String(64 * 1024 * 1024 + 1), 'BLOB_TOO_LARGE']]) {
      const f = fixture([message('bad')]);
      f.state.hook = async path => path.endsWith('/messages/bad/$value') ? new Response(content, { headers: { 'Content-Length': length } }) : undefined;
      await expect(f.run()).rejects.toThrow(code); expect(f.email('bad')).toBeNull(); expect(listSourceArchives(f.account.id).items).toEqual([]);
    }
  });
  it('cancels a stalled MIME body promptly and never commits late bytes', async () => {
    const f = fixture([message('stalled')]); const controller = new AbortController();
    let started!: () => void; const reading = new Promise<void>(done => { started = done; });
    let cancelCount = 0;
    f.state.hook = async path => path.endsWith('/messages/stalled/$value') ? new Response(new ReadableStream({
      start(stream) { stream.enqueue(new Uint8Array([1, 2, 3])); },
      pull() { started(); return new Promise(() => undefined); },
      cancel() { cancelCount++; return new Promise(() => undefined); },
    })) : undefined;
    const pending = f.run({ signal: controller.signal }); await reading; controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancelCount).toBe(1); expect(listSourceArchives(f.account.id).items).toEqual([]); expect(f.email('stalled')).toBeNull();
    f.state.hook = undefined; expect(await f.finish()).toMatchObject({ caughtUp: true });
  });
  it('quarantines malformed items without stalling another account and explicitly retries repaired or deleted identities', async () => {
    const bad = message('bad'); bad.receivedDateTime = 'invalid';
    const f = fixture([bad]); const healthy = fixture([message('healthy')]);
    const results = await Promise.allSettled([f.run(), healthy.run()]);
    expect(results[0].status).toBe('rejected'); expect(results[1].status).toBe('fulfilled');
    expect(healthy.email('healthy')).not.toBeNull(); expect(f.email('bad')).toBeNull();
    const checkpoint = f.cursor(); const failure = listSyncFailures(f.account.id).items[0];
    expect(failure).toMatchObject({ remoteId: 'bad', epoch: 'immutable', reason: 'INVALID_MESSAGE_DATE', status: 'blocked' });
    const count = f.state.calls.length;
    resumeAccountSync(f.account.id); // Account resume preserves failed-item quarantine.
    await expect(f.run()).rejects.toMatchObject({ code: 'SYNC_ITEM_QUARANTINED' });
    expect(f.cursor()).toEqual(checkpoint);
    expect(f.state.calls.slice(count).some(c => c.path.endsWith('/messages/bad'))).toBe(false);
    closeDatabase(); await initDatabase();
    f.state.messages.set('bad', message('bad')); retrySyncItem(f.account.id, failure.id);
    getDatabase().exec(`CREATE TRIGGER fail_quarantine_graph BEFORE INSERT ON emails WHEN NEW.account_id=${f.account.id}
      BEGIN SELECT RAISE(ABORT,'synthetic rollback'); END;`);
    await expect(f.run()).rejects.toThrow('synthetic rollback');
    expect(listSyncFailures(f.account.id).items[0].status).toBe('retry'); expect(f.cursor()).toEqual(checkpoint);
    getDatabase().exec('DROP TRIGGER fail_quarantine_graph'); resumeAccountSync(f.account.id);
    expect(await f.finish()).toMatchObject({ caughtUp: true }); expect(listSyncFailures(f.account.id).items).toEqual([]);
    const gone = message('gone'); gone.receivedDateTime = 'invalid'; f.state.messages.set('gone', gone);
    await expect(f.run()).rejects.toThrow('INVALID_MESSAGE_DATE');
    const absent = listSyncFailures(f.account.id).items[0]; f.state.messages.delete('gone'); retrySyncItem(f.account.id, absent.id);
    expect(await f.finish()).toMatchObject({ caughtUp: true });
    expect(listSyncFailures(f.account.id, { includeResolved: true }).items.find(i => i.id === absent.id)).toMatchObject({ status: 'resolved', resolution: 'absent' });
  });

  it('discovers paginated root, nested and hidden folders across restarts and syncs each independent collection', async () => {
    const f = fixture([message('one'), message('sent', 'sent'), message('nested', 'child'), message('junk', 'hidden')], [
      { id: 'inbox', displayName: 'Inbox' }, { id: 'sent', displayName: 'Sent' }, { id: 'child', displayName: 'Project', parentFolderId: 'inbox' },
      { id: 'hidden', displayName: 'Hidden', isHidden: true }, { id: 'virtual', displayName: 'Search', '@odata.type': '#microsoft.graph.mailSearchFolder' },
    ]);
    f.state.hook = async (path, url) => {
      if (path !== '/v1.0/me/mailFolders') return;
      if (!url.searchParams.has('$skiptoken')) return reply(200, { value: [{ id: 'inbox', displayName: 'Inbox', childFolderCount: 1 }], '@odata.nextLink': `${BASE}/mailFolders?includeHiddenFolders=true&$skiptoken=opaque%2B` });
      return reply(200, { value: [...f.state.folders.values()].filter(x => ['sent', 'hidden', 'virtual'].includes(x.id)).map(x => ({ ...x, childFolderCount: 0 })) });
    };
    expect(await f.run({ maxPages: 1 })).toMatchObject({ caughtUp: false, phase: 'discover' });
    expect(accountHealth(f.account.id)).toMatchObject({ coverage: { state: 'partial', phase: 'discover' } });
    expect(f.job().state.queue[0].link).toContain('$skiptoken=opaque%2B'); closeDatabase(); await initDatabase();
    expect(await f.finish({ maxPages: 3, maxMessages: 1 })).toMatchObject({ caughtUp: true, foldersTotal: 4, foldersCompleted: 4 });
    expect(accountHealth(f.account.id)).toMatchObject({ coverage: { state: 'complete', folders: { complete: 4 } }, sync: { lastAttempt: { outcome: 'complete' }, lastDurableSuccessAt: expect.any(Number) } });
    for (const id of ['one', 'sent', 'nested', 'junk']) expect(f.email(id)).not.toBeNull();
    for (const id of ['inbox', 'sent', 'child', 'hidden']) expect(f.cursor(id)?.cursor).toMatchObject({ identity: 'immutable', phase: 'delta' });
    expect(listFolders(f.account.id).find(x => x.folderId === 'virtual')?.selected).toBe(false);
    expect(f.state.calls.some(c => c.path === '/v1.0/me/messages/delta')).toBe(false);
    expect((await f.scoped(() => f.client.listFolders())).map(x => x.id).sort()).toEqual(['child', 'hidden', 'inbox', 'sent', 'virtual']);
  });
  it('persists partial message pages without promoting a terminal delta link until all IDs commit', async () => {
    const f = fixture([message('one'), message('two'), message('three')]);
    expect(await f.run({ maxMessages: 1 })).toMatchObject({ caughtUp: false, messagesAdded: 1 });
    expect(f.cursor()?.cursor).toMatchObject({ phase: 'next', pending: { ids: ['two', 'three'] } });
    expect(getAccountById(f.account.id)?.syncState?.lastSyncAt).toBeUndefined();
    closeDatabase(); await initDatabase(); expect(await f.run({ maxMessages: 1 })).toMatchObject({ messagesAdded: 1, caughtUp: false });
    await f.finish({ maxMessages: 1 }); expect(f.cursor()?.cursor).toMatchObject({ phase: 'delta', link: terminal('inbox') });
    expect(f.state.calls.filter(c => c.path.endsWith('/messages/delta'))).toHaveLength(1);
    expect(getAccountById(f.account.id)?.syncState?.deltaToken).toBeUndefined();
  });
  it('follows opaque history pages verbatim and fetches full records for partial delta entries', async () => {
    const f = fixture([message('one'), message('two')]);
    const next = `${BASE}/mailfolders('inbox')/messages/delta?$skiptoken=a%2Bb%2F%3D`;
    f.state.hook = async (path, url) => path.endsWith('/messages/delta') ? reply(200, url.searchParams.has('$skiptoken')
      ? { value: [{ id: 'two' }], '@odata.deltaLink': terminal('inbox') }
      : { value: [{ id: 'one' }], '@odata.nextLink': next }) : undefined;
    await f.finish(); expect(f.state.calls.some(c => c.url === next)).toBe(true); expect(f.email('two')?.bodyText).toBe('synthetic body');
  });
  it('keeps one local message and correct source presence when target-folder changes arrive before source removal', async () => {
    const f = fixture([message('moved', 'z-old')], [{ id: 'a-new', displayName: 'New' }, { id: 'z-old', displayName: 'Old' }]);
    await f.finish(); const id = f.email('moved')!.id; f.state.messages.get('moved')!.parentFolderId = 'a-new';
    f.state.hook = async path => path === '/v1.0/me/mailFolders/z-old/messages/delta'
      ? reply(200, { value: [{ id: 'moved', '@removed': { reason: 'deleted' } }], '@odata.deltaLink': terminal('z-old') }) : undefined;
    await f.finish(); expect(f.email('moved')?.id).toBe(id);
    expect(listMessageSources(f.account.id, id).filter(s => s.present).map(s => s.folderId)).toEqual(['a-new']);
    expect(getDatabase().prepare('SELECT COUNT(*) n FROM emails WHERE account_id=?').get(f.account.id)).toEqual({ n: 1 });
  });
  it('retains archived content on deletion and corrects sources when a folder disappears', async () => {
    const f = fixture([message('deleted')]); await f.finish(); f.state.messages.delete('deleted');
    f.state.hook = async path => path.endsWith('/messages/delta') ? reply(200, { value: [{ id: 'deleted', '@removed': { reason: 'deleted' } }], '@odata.deltaLink': terminal('inbox') }) : undefined;
    await f.finish(); expect(f.email('deleted')?.bodyText).toBe('synthetic body'); expect(listMessageSources(f.account.id, f.email('deleted')!.id).every(s => !s.present)).toBe(true);
    f.state.hook = undefined; f.state.folders.clear(); expect(await f.finish()).toMatchObject({ foldersTotal: 0, caughtUp: true });
    expect(f.email('deleted')).not.toBeNull();
  });
  it.each([{ status: 410, code: 'resyncRequired' }, { status: 400, code: 'ErrorInvalidSyncStateData' }])('reconciles expired folder state ($status/$code) without losing archived messages', async ({ status, code }) => {
    const f = fixture([message('one'), message('deleted')]); await f.finish(); f.state.messages.delete('deleted'); f.state.messages.set('new', message('new'));
    let expired = false;
    f.state.hook = async (path, url) => { if (path.endsWith('/messages/delta') && url.searchParams.has('$deltatoken') && !expired) { expired = true; return reply(status, { error: { code } }); } };
    await f.finish({ maxPages: 2, maxMessages: 1 }); expect(expired).toBe(true); expect(f.email('new')).not.toBeNull();
    expect(f.email('deleted')?.bodyText).toBe('synthetic body'); expect(listMessageSources(f.account.id, f.email('deleted')!.id).every(s => !s.present)).toBe(true);
  });
  it('rolls back message writes, job progress and the folder checkpoint on a storage failure', async () => {
    const f = fixture([message('good'), message('bad')]);
    getDatabase().exec("CREATE TRIGGER fail_graph_page BEFORE INSERT ON emails WHEN NEW.provider_message_id='bad' BEGIN SELECT RAISE(ABORT,'synthetic failure'); END;");
    await expect(f.run()).rejects.toThrow(); expect(f.email('good')).toBeNull(); expect(f.cursor()?.cursor).toMatchObject({ phase: 'next', pending: { ids: ['good', 'bad'] } });
    expect(getAccountById(f.account.id)?.syncState?.lastSyncAt).toBeUndefined();
    getDatabase().exec('DROP TRIGGER fail_graph_page'); resumeAccountSync(f.account.id); await f.finish();
    expect(getDatabase().prepare('SELECT COUNT(*) n FROM message_sources WHERE account_id=?').get(f.account.id)).toEqual({ n: 2 });
  });
  it('does not swallow attachment failures and preserves attachment identity/cache paths on replay', async () => {
    const f = fixture([message('one')]); f.state.attachments.set('one', [{ id: 'att', name: 'fixture.txt', contentType: 'text/plain', size: 7, isInline: true }]);
    let fail = true; f.state.hook = async path => path.endsWith('/attachments') && fail ? reply(403, { error: { message: 'must not be logged' } }) : undefined;
    await expect(f.run()).rejects.toThrow('Graph request failed (403)'); expect(f.email('one')).toBeNull();
    fail = false; resumeAccountSync(f.account.id); await f.finish(); const attachment = getAttachmentsByEmailId(f.email('one')!.id)[0];
    getDatabase().prepare('UPDATE attachments SET local_path=? WHERE id=?').run(join(root, 'cache'), attachment.id);
    await f.finish(); expect(f.email('one')?.hasAttachments).toBe(true);
    expect(getAttachmentsByEmailId(f.email('one')!.id)[0]).toMatchObject({ id: attachment.id, localPath: join(root, 'cache') });
  });
  it('migrates legacy message/attachment IDs atomically without replacing archive rows or cached files', async () => {
    const f = fixture([message('immutable-old')]);
    const old = upsertEmail({ accountId: f.account.id, providerMessageId: 'old', from: { address: 'sender@example.invalid' }, to: [], subject: 'legacy', bodyText: 'legacy body', date: '2026-12-07T00:00:00Z' });
    const attachment = createAttachment({ emailId: old.id, providerAttachmentId: 'old-att', filename: 'fixture.txt', mimeType: 'text/plain', sizeBytes: 7, localPath: join(root, 'legacy-cache') });
    f.state.attachments.set('immutable-old', [{ id: 'immutable-old-att', name: 'fixture.txt', contentType: 'text/plain', size: 7, isInline: false }]);
    getDatabase().prepare("UPDATE accounts SET delta_token='unqualified-legacy' WHERE id=?").run(f.account.id);
    expect(await f.run({ maxPages: 1 })).toMatchObject({ phase: 'discover', caughtUp: false });
    expect(f.email('immutable-old')).toMatchObject({ id: old.id, bodyText: 'legacy body' });
    expect(getAttachmentsByEmailId(old.id)[0]).toMatchObject({ id: attachment.id, providerAttachmentId: 'immutable-old-att', localPath: join(root, 'legacy-cache') });
    closeDatabase(); await initDatabase(); await f.finish(); expect(f.email('immutable-old')?.id).toBe(old.id);
    expect(getAttachmentsByEmailId(old.id)[0].id).toBe(attachment.id);
    expect(f.state.calls.filter(c => c.method === 'POST')).toHaveLength(1);
    expect(getAccountById(f.account.id)?.syncState?.deltaToken).toBeUndefined();
  });
  it('fails closed on incomplete or conflicting legacy ID conversion without discarding either source', async () => {
    const f = fixture(); for (const id of ['old-one', 'old-two']) upsertEmail({ accountId: f.account.id, providerMessageId: id, from: { address: 'sender@example.invalid' }, to: [], subject: id, date: '2026-12-07T00:00:00Z' });
    f.state.translations.set('old-one', 'same'); f.state.translations.set('old-two', 'same');
    await expect(f.run()).rejects.toThrow('LEGACY_ID_CONFLICT'); expect(f.email('old-one')).not.toBeNull(); expect(f.email('old-two')).not.toBeNull(); expect(f.email('same')).toBeNull();
    expect(f.job().state.migrationAfter).toBe(0);
    f.state.hook = async path => path.endsWith('/translateExchangeIds') ? reply(200, { value: [] }) : undefined;
    resumeAccountSync(f.account.id);
    await expect(f.run()).rejects.toThrow('ID_TRANSLATION_INCOMPLETE'); expect(f.job().state.migrationAfter).toBe(0);
  });
  it('rejects off-host, wrong-account and wrong-folder continuations while accepting documented OData key syntax', async () => {
    const f = fixture();
    const expected = '/v1.0/me/mailFolders/A%2FB%3D/messages/delta';
    const valid = `${BASE}/mailfolders('A%2FB=')/messages/delta?$skiptoken=opaque%2B`;
    expect(validateGraphLink(valid, expected)).toBe(valid);
    for (const link of ['https://evil.invalid/v1.0/me/messages', `${BASE}/mailFolders/other/messages/delta`, 'https://graph.microsoft.com/v1.0/users/other/messages', `${BASE}/mailfolders('a%2FB=')/messages/delta`]) expect(() => validateGraphLink(link, expected)).toThrow();
    f.state.hook = async path => path.endsWith('/messages/delta') ? reply(200, { value: [], '@odata.nextLink': 'https://evil.invalid/leak' }) : undefined;
    await expect(f.run()).rejects.toThrow('continuation'); expect(f.cursor()?.cursor).toMatchObject({ phase: 'next' });
    expect(f.state.calls.every(c => c.url.startsWith('https://graph.microsoft.com/'))).toBe(true);
  });
  it('rejects stale collectors and policy revocation after a message request returns', async () => {
    const f = fixture([message('one')]); await f.finish(); let peerRan = false;
    f.state.hook = async path => { if (path === '/v1.0/me/messages/one' && !peerRan) {
      peerRan = true; getDatabase().prepare('UPDATE sync_schedule SET expires_at=0 WHERE account_id=?').run(f.account.id);
      await f.finish();
    } };
    await expect(f.run()).rejects.toMatchObject({ code: 'SYNC_LEASE_LOST' }); expect(f.job().state.phase).toBe('ready');
    f.state.hook = async path => { if (path === '/v1.0/me/messages/one') getDatabase().prepare("UPDATE account_content_policy SET policy='{}' WHERE account_id=?").run(f.account.id); };
    await expect(f.run()).rejects.toThrow('disclosure'); expect(f.cursor()?.cursor).toMatchObject({ pending: { ids: ['one'] } });
  });
  it('rejects a duplicate collector before another Graph request', async () => {
    const f = fixture([message('one')]); let checked = false;
    f.state.hook = async path => {
      if (path !== '/v1.0/me/messages/one') return;
      const requests = f.state.calls.length;
      await expect(f.run()).rejects.toMatchObject({ code: 'SYNC_IN_PROGRESS' });
      expect(f.state.calls).toHaveLength(requests); checked = true;
    };
    expect(await f.finish()).toMatchObject({ caughtUp: true }); expect(checked).toBe(true);
  });
  it('cancels Graph fetch during a body request and retains the pending cursor', async () => {
    const f = fixture([message('one')]); const controller = new AbortController(); let captured: AbortSignal | undefined;
    f.state.hook = async (path, _url, init) => {
      if (path !== '/v1.0/me/messages/one') return;
      captured = init.signal ?? undefined;
      controller.abort();
      return reply(200, message('one'));
    };
    await expect(f.run({ signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(captured?.aborted).toBe(true); expect(f.email('one')).toBeNull();
    expect(f.cursor()?.cursor).toMatchObject({ pending: { ids: ['one'] } });
    f.state.hook = undefined; expect(await f.finish()).toMatchObject({ caughtUp: true, messagesAdded: 1 });
  });
  it('rechecks lease ownership before retrying a transient Graph response', async () => {
    const f = fixture([message('one')], undefined, 4); let requests = 0;
    f.state.hook = async path => {
      if (path !== '/v1.0/me/messages/one') return;
      requests++; getDatabase().prepare('UPDATE sync_schedule SET expires_at=0 WHERE account_id=?').run(f.account.id);
      return reply(503, {});
    };
    await expect(f.run()).rejects.toMatchObject({ code: 'SYNC_LEASE_LOST' });
    expect(requests).toBe(1); expect(f.email('one')).toBeNull();
    expect(f.cursor()?.cursor).toMatchObject({ pending: { ids: ['one'] } });
  });
  it('qualifies empty folders and empty hierarchies without inventing a mailbox-wide delta token', async () => {
    const emptyFolder = fixture(); expect(await emptyFolder.finish()).toMatchObject({ caughtUp: true, foldersTotal: 1, messagesAdded: 0 });
    const emptyMailbox = fixture([], []); expect(await emptyMailbox.finish()).toMatchObject({ caughtUp: true, foldersTotal: 0 });
    expect(getAccountById(emptyMailbox.account.id)?.syncState?.deltaToken).toBeUndefined();
  });
  it('completes all attachment metadata pages while preserving the opaque continuation', async () => {
    const f = fixture([message('one')]); const link = `${BASE}/messages/one/attachments?$skiptoken=opaque%2B&$select=id,name,contentType,size,isInline`;
    f.state.hook = async (path, url) => path.endsWith('/attachments') ? reply(200, { value: [{ id: url.searchParams.has('$skiptoken') ? 'second' : 'first', name: 'fixture.txt', size: 1, contentType: 'text/plain' }],
      ...(url.searchParams.has('$skiptoken') ? {} : { '@odata.nextLink': link }) }) : undefined;
    await f.finish(); expect(getAttachmentsByEmailId(f.email('one')!.id)).toHaveLength(2); expect(f.state.calls.some(c => c.url === link)).toBe(true);
  });
  it('rejects ambiguous delta completion and recovers an expired discovery continuation', async () => {
    const f = fixture(); let expire = true;
    f.state.hook = async path => { if (path === '/v1.0/me/mailFolders' && expire) { expire = false; return reply(410, { error: { code: 'resyncRequired' } }); } };
    await f.finish(); const before = f.cursor();
    f.state.hook = async path => path.endsWith('/messages/delta') ? reply(200, { value: [], '@odata.nextLink': terminal('inbox'), '@odata.deltaLink': terminal('inbox') }) : undefined;
    await expect(f.run()).rejects.toThrow('INVALID_DELTA_PAGE'); expect(f.cursor()).toEqual(before);
  });
  it('marks a folder removed during collection without deleting its archived messages', async () => {
    const f = fixture([message('one')]); await f.finish();
    f.state.hook = async path => path.endsWith('/messages/delta') ? reply(404, { error: { code: 'ErrorItemNotFound' } }) : undefined;
    expect(await f.finish()).toMatchObject({ caughtUp: true }); expect(f.email('one')?.bodyText).toBe('synthetic body');
    expect(listMessageSources(f.account.id, f.email('one')!.id).every(s => !s.present)).toBe(true);
    expect(getDatabase().prepare('SELECT present FROM graph_folder_inventory WHERE account_id=?').get(f.account.id)).toEqual({ present: 0 });
  });
  it('isolates discovery/job state across account-scoped credentials', async () => {
    const f = fixture(); const other = fixture(); await other.finish();
    await expect(f.scoped(async () => readGraphJob(other.account.id))).rejects.toThrow('Access denied');
    expect(f.job()).toBeNull();
  });
  it('uses the durable adapter from MCP and resumes a never-completed account through the real daemon', async () => {
    const f = fixture([message('one'), message('two')]); getDatabase().prepare('UPDATE accounts SET is_active=0 WHERE id<>?').run(f.account.id);
    const output = JSON.parse((await withAccessToken(f.grant.token, () => allTools.find(t => t.definition.name === 'mail_sync')!.handler({ accountId: f.account.id, maxMessages: 1 }))).content[0].text);
    expect(output).toMatchObject({ success: true, caughtUp: false }); expect(getAccountById(f.account.id)?.syncState?.deltaToken).toBeUndefined();
    expect(await pollOutlookAccounts()).toMatchObject({ polled: 1, errors: [] }); expect(f.job().state.phase).toBe('ready'); expect(f.email('two')).not.toBeNull();
  });
});

it('collects from the scoped OAuth timer entry point and resumes a second activation', async () => {
  const { collectOAuthAccount } = await import('../../cli/commands/oauth-sync.js');
  const f = fixture([message('timer-message')]);
  const other = fixture([]);
  const tokenFile = join(root, 'timer.token');
  const secretFile = join(root, 'timer.secret');
  writeFileSync(tokenFile, f.grant.token, { mode: 0o600 });
  writeFileSync(secretFile, 'synthetic-only', { mode: 0o400 });
  const originalTokenFile = process.env.INTENTMAIL_ACCESS_TOKEN_FILE;
  const originalSecretFile = process.env.OUTLOOK_CLIENT_SECRET_FILE;
  process.env.INTENTMAIL_ACCESS_TOKEN_FILE = tokenFile;
  process.env.OUTLOOK_CLIENT_SECRET_FILE = secretFile;
  try {
    await expect(collectOAuthAccount(other.account.id)).rejects.toThrow();
    await collectOAuthAccount(f.account.id);
    await collectOAuthAccount(f.account.id);
    await initDatabase();
    expect(f.email('timer-message')).toBeTruthy();
    expect(other.email('timer-message')).toBeNull();
  } finally {
    if (originalTokenFile === undefined) delete process.env.INTENTMAIL_ACCESS_TOKEN_FILE;
    else process.env.INTENTMAIL_ACCESS_TOKEN_FILE = originalTokenFile;
    if (originalSecretFile === undefined) delete process.env.OUTLOOK_CLIENT_SECRET_FILE;
    else process.env.OUTLOOK_CLIENT_SECRET_FILE = originalSecretFile;
    await initDatabase();
  }
});
