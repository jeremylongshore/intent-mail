import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const root = mkdtempSync(join(tmpdir(), 'intentmail-open-format-'));
const mask = process.umask(); process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
delete process.env.INTENTMAIL_MASTER_KEY_FILE;
delete process.env.INTENTMAIL_MASTER_KEY_REFERENCE_FILE;
process.env.INTENTMAIL_MASTER_KEY = 'c'.repeat(64);
const { initDatabase, closeDatabase } = await import('./database.js');
const { runMigrations } = await import('./migrations.js');
const { createAccount } = await import('./services/account-storage.js');
const { captureOriginal, readOriginal, listSourceArchives } = await import('./services/source-archive.js');
const { runAccountSync } = await import('../sync/account-lease.js');
const { approveFixtureAccount } = await import('../../tests/helpers/account-permissions.js');
const { issueAccessGrant, withAccessToken } = await import('../security/access.js');
const { writeContentPolicy, readContentPolicy } = await import('../security/content-policy.js');
const { EmailProvider } = await import('../types/account.js');
const { exportOpenArchive } = await import('./services/archive-open-format.js');
const { importOpenArchive } = await import('./services/archive-open-format.js');
const { decodeMboxrd } = await import('./mbox.js');
const { preparePrivateDirectory, writePrivateFile } = await import('./private-state.js');
const { EXPORTS_DIR } = await import('../config.js');

beforeAll(async () => { await initDatabase(); runMigrations(); });
afterAll(() => { closeDatabase(); process.umask(mask); rmSync(root, { recursive: true, force: true }); });

describe('open-format original exports', () => {
  it('restores the dev-server mixed-provider export into an empty archive', async () => {
    const start = performance.now();
    const fixture = new URL('../../tests/fixtures/mixed-provider-export/', import.meta.url);
    const directory = join(EXPORTS_DIR, 'restore-fixture');
    preparePrivateDirectory(join(directory, 'messages'));
    const manifestBytes = readFileSync(new URL('manifest.json', fixture));
    const manifest = JSON.parse(manifestBytes.toString()) as Awaited<ReturnType<typeof exportOpenArchive>>['manifest'];
    expect(manifest.sources.map(source => source.provider)).toEqual(['gmail', 'outlook', 'imap']);
    writePrivateFile(join(directory, 'manifest.json'), manifestBytes);
    for (const source of manifest.sources) {
      const file = source.file!;
      expect(file).toMatch(/^messages\/[0-9]+-[0-9]+-[a-f0-9]{64}\.eml$/);
      writePrivateFile(join(directory, file), readFileSync(new URL(file, fixture)));
      expect(statSync(join(directory, file)).mode & 0o777).toBe(0o600);
    }

    const account = createAccount({ provider: EmailProvider.IMAP, email: 'restore@example.invalid' });
    approveFixtureAccount(account.id);
    const grant = issueAccessGrant({ label: 'synthetic restore', accountIds: [account.id], capabilities: ['read', 'sync'] });
    await withAccessToken(grant.token, async () => {
      expect(listSourceArchives(account.id).items).toHaveLength(0);
      expect(await importOpenArchive(account.id, directory)).toMatchObject({ imported: 3, skipped: 0, errors: [] });
      expect(await importOpenArchive(account.id, directory)).toMatchObject({ imported: 0, skipped: 3, errors: [] });
      const hashes = listSourceArchives(account.id).items.map(item =>
        createHash('sha256').update(readOriginal(account.id, item.id)).digest('hex'));
      expect(hashes.sort()).toEqual(manifest.sources.map(source => source.sha256).sort());
    });
    expect(statSync(join(root, 'mail.db')).mode & 0o777).toBe(0o600);
    console.info(JSON.stringify({ restore: 'mixed-provider-eml', verifiedOriginals: 3, duplicateSkips: 3,
      databaseMode: '0600', inputMode: '0600', keySource: 'synthetic test environment', elapsedMs: Math.round(performance.now() - start) }));
  });

  it('imports raw MIME samples exported by pinned external mail clients byte-for-byte', async () => {
    const destination = createAccount({ provider: EmailProvider.IMAP, email: 'vendor-fixture@example.invalid' });
    approveFixtureAccount(destination.id);
    const fixtureRoot = new URL('../../tests/fixtures/vendor-exports/', import.meta.url);
    const files = ['himalaya-business-attachment.eml', 'himalaya-personal-unicode.eml', 'himalaya-work-plain.eml',
      'mailarchiver-attachment.eml', 'mailarchiver-unicode.eml', 'mailarchiver-plain.eml'];
    const directory = join(EXPORTS_DIR, 'vendor-format-samples'); preparePrivateDirectory(EXPORTS_DIR);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    for (const file of files) writePrivateFile(join(directory, file), readFileSync(new URL(file, fixtureRoot)));
    const importer = issueAccessGrant({ label: 'synthetic vendor format samples', accountIds: [destination.id], capabilities: ['read', 'sync'] });
    const imported = await withAccessToken(importer.token, () => importOpenArchive(destination.id, directory));
    expect(imported).toMatchObject({ imported: files.length, skipped: 0, errors: [] });
    const records = await withAccessToken(importer.token, () => listSourceArchives(destination.id));
    expect(records.items).toHaveLength(files.length);
    for (const file of files) {
      const expected = readFileSync(new URL(file, fixtureRoot));
      expect(records.items.some(item => item.sha256 === createHash('sha256').update(expected).digest('hex'))).toBe(true);
    }
  });

  it('exports exact EML, Maildir and mboxrd bytes with a content-free integrity manifest', async () => {
    const account = createAccount({ provider: EmailProvider.IMAP, email: 'synthetic@example.invalid' });
    approveFixtureAccount(account.id);
    const original = Buffer.from('From: sender@example.invalid\r\nTo: user@example.invalid\r\nSubject: PRIVATE_BODY_CANARY\r\n\r\nFrom body line\r\n>From quoted line\r\n');
    const sourceId = await withAccessToken(issueAccessGrant({ label: 'synthetic import fixture', accountIds: [account.id], capabilities: ['read', 'sync'] }).token,
      () => runAccountSync(account.id, () => captureOriginal({ accountId: account.id, folderId: 'INBOX', epoch: '1', remoteId: 'remote-1' }, [original])));
    const exporter = issueAccessGrant({ label: 'synthetic export fixture', accountIds: [account.id], capabilities: ['read', 'export'] });
    const eml = await withAccessToken(exporter.token, () => exportOpenArchive(account.id, 'eml'));
    const item = eml.manifest.sources[0];
    expect(item).toMatchObject({ sourceId, sha256: createHash('sha256').update(original).digest('hex'), size: original.length, file: expect.stringMatching(/\.eml$/) });
    expect(readFileSync(join(eml.directory, item.file!))).toEqual(original);
    expect(eml.manifest.errors).toEqual([]);
    expect(JSON.stringify(eml.manifest)).not.toContain('PRIVATE_BODY_CANARY');
    expect(JSON.stringify(eml.manifest)).not.toContain(exporter.token);

    const maildir = await withAccessToken(exporter.token, () => exportOpenArchive(account.id, 'maildir'));
    expect(readFileSync(join(maildir.directory, maildir.manifest.sources[0].file!))).toEqual(original);
    const mbox = await withAccessToken(exporter.token, () => exportOpenArchive(account.id, 'mbox'));
    const mboxBytes = readFileSync(join(mbox.directory, 'archive.mbox'));
    expect(decodeMboxrd(mboxBytes)).toEqual([original]);
    expect(readOriginal(account.id, sourceId)).toEqual(original);
  });

  it('requires explicit export capability and account export policy', async () => {
    const account = createAccount({ provider: EmailProvider.IMAP, email: 'private@example.invalid' }); approveFixtureAccount(account.id);
    writeContentPolicy(account.id, { ...readContentPolicy(account.id), exportsAllowed: false });
    const token = issueAccessGrant({ label: 'read only synthetic', accountIds: [account.id], capabilities: ['read'] }).token;
    await expect(withAccessToken(token, () => exportOpenArchive(account.id, 'eml'))).rejects.toThrow('Access denied');
    const exportOnlyPolicy = issueAccessGrant({ label: 'export permission synthetic', accountIds: [account.id], capabilities: ['read', 'export'] }).token;
    await expect(withAccessToken(exportOnlyPolicy, () => exportOpenArchive(account.id, 'eml'))).rejects.toMatchObject({ code: 'DISCLOSURE_DENIED' });
  });

  it('round-trips an archive into a clean account and resumes idempotently', async () => {
    const source = createAccount({ provider: EmailProvider.IMAP, email: 'source@example.invalid' });
    const destination = createAccount({ provider: EmailProvider.IMAP, email: 'destination@example.invalid' });
    approveFixtureAccount(source.id); approveFixtureAccount(destination.id);
    const original = Buffer.from('From: sender@example.invalid\r\nTo: user@example.invalid\r\nSubject: Round trip\r\nDate: Tue, 01 Jan 2019 00:00:00 +0000\r\nMessage-ID: <synthetic-1@example.invalid>\r\n\r\nOriginal body\r\nFrom escaped line\r\n');
    const writer = issueAccessGrant({ label: 'source synthetic capture', accountIds: [source.id], capabilities: ['read', 'sync'] });
    await withAccessToken(writer.token, () => runAccountSync(source.id, () => captureOriginal({ accountId: source.id, folderId: 'INBOX', epoch: '1', remoteId: 'fixture-1' }, [original])));
    const exporter = issueAccessGrant({ label: 'roundtrip export', accountIds: [source.id], capabilities: ['read', 'export'] });
    const archive = await withAccessToken(exporter.token, () => exportOpenArchive(source.id, 'mbox'));
    const legacyManifest = structuredClone(archive.manifest);
    delete legacyManifest.accountIds;
    for (const item of legacyManifest.sources) { delete item.sourceAccountId; delete item.provider; }
    writeFileSync(archive.manifestPath, `${JSON.stringify(legacyManifest)}\n`, { mode: 0o600 });
    const importer = issueAccessGrant({ label: 'roundtrip import', accountIds: [destination.id], capabilities: ['read', 'sync'] });
    const first = await withAccessToken(importer.token, () => importOpenArchive(destination.id, archive.directory));
    const second = await withAccessToken(importer.token, () => importOpenArchive(destination.id, archive.directory));
    expect(first).toMatchObject({ imported: 1, skipped: 0, errors: [] });
    expect(second).toMatchObject({ imported: 0, skipped: 1, errors: [] });
    const imported = await withAccessToken(importer.token, () => listSourceArchives(destination.id));
    expect(imported.items).toHaveLength(1);
    expect(await withAccessToken(importer.token, () => readOriginal(destination.id, imported.items[0].id))).toEqual(original);
    expect(imported.items[0].sha256).toBe(createHash('sha256').update(original).digest('hex'));
  });

  it('round-trips a combined Gmail, Outlook and IMAP archive with origin provenance and exact hashes', async () => {
    const oauthTokens = { accessToken: 'synthetic-access-token', refreshToken: 'synthetic-refresh-token', expiresAt: '2030-01-01T00:00:00.000Z' };
    const sources = [
      createAccount({ provider: EmailProvider.GMAIL, email: 'gmail-fixture@example.invalid', tokens: oauthTokens }),
      createAccount({ provider: EmailProvider.OUTLOOK, email: 'outlook-fixture@example.invalid', tokens: oauthTokens }),
      createAccount({ provider: EmailProvider.IMAP, email: 'imap-fixture@example.invalid' }),
    ];
    for (const account of sources) approveFixtureAccount(account.id);
    const originals = sources.map((account, index) => Buffer.from(
      `From: sender${index}@example.invalid\r\nTo: user@example.invalid\r\nSubject: provider ${account.provider}\r\nDate: Tue, 01 Jan 2019 00:00:00 +0000\r\nMessage-ID: <${account.provider}@example.invalid>\r\n\r\nSynthetic body ${account.provider}\r\n`));
    const writer = issueAccessGrant({ label: 'mixed provider synthetic capture', accountIds: sources.map(account => account.id), capabilities: ['read', 'sync'] });
    for (let index = 0; index < sources.length; index++) {
      const account = sources[index]!; const original = originals[index]!;
      await withAccessToken(writer.token, () => runAccountSync(account.id, () => captureOriginal({ accountId: account.id,
        folderId: 'INBOX', epoch: 'synthetic-1', remoteId: `source-${index + 1}` }, [original])));
    }
    const exporter = issueAccessGrant({ label: 'mixed provider synthetic export', accountIds: sources.map(account => account.id), capabilities: ['read', 'export'] });
    for (const format of ['eml', 'maildir', 'mbox'] as const) {
      const archive = await withAccessToken(exporter.token, () => exportOpenArchive(sources.map(account => account.id), format));
      expect(archive.manifest.accountIds).toEqual(sources.map(account => account.id).sort((a, b) => a - b));
      expect(archive.manifest.sources.map(source => source.provider).sort()).toEqual(['gmail', 'imap', 'outlook']);
      expect(archive.manifest.sources.map(source => source.sha256).sort()).toEqual(originals.map(bytes => createHash('sha256').update(bytes).digest('hex')).sort());
      expect(JSON.stringify(archive.manifest)).not.toContain('Synthetic body');
      expect(JSON.stringify(archive.manifest)).not.toContain('synthetic-access-token');
      const destination = createAccount({ provider: EmailProvider.IMAP, email: `mixed-${format}-destination@example.invalid` }); approveFixtureAccount(destination.id);
      const importer = issueAccessGrant({ label: `mixed provider ${format} synthetic import`, accountIds: [destination.id], capabilities: ['read', 'sync'] });
      await expect(withAccessToken(importer.token, () => importOpenArchive(destination.id, archive.directory, {
        onItemComplete(progress) { if (progress.item === 1 && progress.outcome === 'imported') throw new Error('synthetic interruption at durable boundary'); },
      }))).rejects.toThrow('synthetic interruption at durable boundary');
      const imported = await withAccessToken(importer.token, () => importOpenArchive(destination.id, archive.directory));
      expect(imported).toMatchObject({ imported: 2, skipped: 1, errors: [] });
      const importedSources = await withAccessToken(importer.token, () => listSourceArchives(destination.id));
      expect(importedSources.items.map(source => source.sha256).sort()).toEqual(originals.map(bytes => createHash('sha256').update(bytes).digest('hex')).sort());
      expect(importedSources.items).toHaveLength(3);
      expect(importedSources.items.map(source => source.folderId).join(' ')).toContain('open-format:gmail:');
      expect(importedSources.items.map(source => source.folderId).join(' ')).toContain('open-format:outlook:');
      expect(importedSources.items.map(source => source.folderId).join(' ')).toContain('open-format:imap:');
    }
  }, 30_000);

  it('survives an OS process kill after a committed item and resumes without loss or duplication', async () => {
    const source = createAccount({ provider: EmailProvider.IMAP, email: 'kill-source@example.invalid' });
    approveFixtureAccount(source.id);
    const originals = [1, 2, 3].map(index => Buffer.from(
      `From: sender${index}@example.invalid\r\nTo: user@example.invalid\r\nSubject: kill fixture ${index}\r\nDate: Tue, 01 Jan 2019 00:00:00 +0000\r\nMessage-ID: <kill-${index}@example.invalid>\r\n\r\nSynthetic body ${index}\r\n`));
    const capture = issueAccessGrant({ label: 'process-kill source capture', accountIds: [source.id], capabilities: ['read', 'sync'] });
    await withAccessToken(capture.token, () => runAccountSync(source.id, async () => {
      for (let index = 0; index < originals.length; index++) {
        await captureOriginal({ accountId: source.id, folderId: 'INBOX', epoch: 'kill-fixture', remoteId: `kill-${index + 1}` }, [originals[index]!]);
      }
    }));
    const exporter = issueAccessGrant({ label: 'process-kill source export', accountIds: [source.id], capabilities: ['read', 'export'] });
    const archive = await withAccessToken(exporter.token, () => exportOpenArchive(source.id, 'eml'));
    const worker = `
      const { initDatabase } = await import('./src/storage/database.ts');
      const { withAccessToken } = await import('./src/security/access.ts');
      const { importOpenArchive } = await import('./src/storage/services/archive-open-format.ts');
      await initDatabase();
      await withAccessToken(process.env.INTENTMAIL_TEST_GRANT, () => importOpenArchive(Number(process.env.INTENTMAIL_TEST_ACCOUNT), process.env.INTENTMAIL_TEST_ARCHIVE, {
        onItemComplete(progress) { if (progress.item === Number(process.env.INTENTMAIL_TEST_KILL_AFTER)) process.kill(process.pid, 'SIGKILL'); },
      }));
      process.exit(9);
    `;
    for (const killAfter of [1, 2, 3]) {
      const destination = createAccount({ provider: EmailProvider.IMAP, email: `kill-destination-${killAfter}@example.invalid` });
      approveFixtureAccount(destination.id);
      const importer = issueAccessGrant({ label: `process-kill destination ${killAfter}`, accountIds: [destination.id], capabilities: ['read', 'sync'] });
      const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', worker], {
        cwd: process.cwd(),
        env: { ...process.env, INTENTMAIL_TEST_GRANT: importer.token, INTENTMAIL_TEST_ACCOUNT: String(destination.id),
          INTENTMAIL_TEST_ARCHIVE: archive.directory, INTENTMAIL_TEST_KILL_AFTER: String(killAfter) },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let childStderr = '';
      child.stderr.setEncoding('utf8'); child.stderr.on('data', chunk => { childStderr += chunk; });
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal }));
      });
      expect(exit, childStderr).toEqual({ code: null, signal: 'SIGKILL' });

      const resumed = await withAccessToken(importer.token, () => importOpenArchive(destination.id, archive.directory));
      expect(resumed).toEqual({ imported: originals.length - killAfter, skipped: killAfter, errors: [] });
      const imported = await withAccessToken(importer.token, () => listSourceArchives(destination.id));
      expect(imported.items).toHaveLength(originals.length);
      expect(imported.items.map(item => item.sha256).sort()).toEqual(originals.map(bytes => createHash('sha256').update(bytes).digest('hex')).sort());
    }
  }, 30_000);

  it('imports raw EML from a private Maildir-style folder without an IntentMail manifest', async () => {
    const destination = createAccount({ provider: EmailProvider.IMAP, email: 'external@example.invalid' }); approveFixtureAccount(destination.id);
    preparePrivateDirectory(EXPORTS_DIR);
    const folder = join(EXPORTS_DIR, 'external-maildir'); preparePrivateDirectory(folder);
    const original = Buffer.from('From: sender@example.invalid\r\nTo: user@example.invalid\r\nSubject: External EML\r\nDate: Tue, 01 Jan 2019 00:00:00 +0000\r\n\r\nExternal raw body\r\n');
    const messageDir = join(folder, 'Maildir', 'cur'); preparePrivateDirectory(join(folder, 'Maildir')); preparePrivateDirectory(messageDir);
    writePrivateFile(join(messageDir, 'message-1.eml'), original);
    const importer = issueAccessGrant({ label: 'external Maildir fixture', accountIds: [destination.id], capabilities: ['read', 'sync'] });
    const imported = await withAccessToken(importer.token, () => importOpenArchive(destination.id, folder));
    expect(imported).toMatchObject({ imported: 1, skipped: 0, errors: [] });
  });

  it('reports corrupt external messages per item and continues importing valid siblings', async () => {
    const destination = createAccount({ provider: EmailProvider.IMAP, email: 'partial@example.invalid' }); approveFixtureAccount(destination.id);
    preparePrivateDirectory(EXPORTS_DIR);
    const folder = join(EXPORTS_DIR, 'partial-maildir'); preparePrivateDirectory(folder);
    const valid = Buffer.from('From: sender@example.invalid\r\nTo: user@example.invalid\r\nSubject: Valid sibling\r\nDate: Tue, 01 Jan 2019 00:00:00 +0000\r\n\r\nValid\r\n');
    writePrivateFile(join(folder, '01.eml'), valid);
    writePrivateFile(join(folder, '02.eml'), Buffer.from('not an RFC message'));
    const importer = issueAccessGrant({ label: 'partial import fixture', accountIds: [destination.id], capabilities: ['read', 'sync'] });
    const imported = await withAccessToken(importer.token, () => importOpenArchive(destination.id, folder));
    expect(imported.imported).toBe(1);
    expect(imported.errors).toEqual([{ sourceId: 2, code: 'ARCHIVE_IMPORT_ITEM_FAILED' }]);
  });
});
