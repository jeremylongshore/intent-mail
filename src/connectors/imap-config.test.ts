import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root = mkdtempSync(join(tmpdir(), 'intentmail-secret-ref-'));
const sopsPath = join(root, 'mail.sops.env');
writeFileSync(sopsPath, 'encrypted fixture', { mode: 0o600 });
afterAll(() => rmSync(root, { recursive: true, force: true }));
import { hasImapConfiguration, imapConfigFromEnv, resolveImapSecret, validateImapConfig } from './imap-config.js';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));
afterEach(() => vi.resetAllMocks());

describe('IMAP configuration and secret references', () => {
  const env = { IMAP_HOST: 'imap.example.test', IMAP_USER: 'mail@example.test', IMAP_PASSWORD: 'synthetic' };
  it('selects a generic host independently of Gmail and defaults to private TLS reads', () => {
    expect(imapConfigFromEnv({ ...env, GMAIL_APP_PASSWORD: 'stale', GMAIL_USER_EMAIL: 'stale@example.test' }))
      .toEqual({ host: env.IMAP_HOST, user: env.IMAP_USER, port: 993, tls: 'implicit',
        password: { kind: 'env', name: 'IMAP_PASSWORD' }, preset: 'generic', readOnly: true });
    expect(imapConfigFromEnv({ ...env, IMAP_TLS: 'starttls' })).toMatchObject({ port: 143, tls: 'starttls' });
  });
  it('retains an optional Gmail preset only without generic IMAP settings', () => {
    expect(imapConfigFromEnv({ GMAIL_USER_EMAIL: 'synthetic@example.test', GMAIL_APP_PASSWORD: 'synthetic' }))
      .toMatchObject({ host: 'imap.gmail.com', preset: 'gmail', readOnly: true });
    expect(hasImapConfiguration({})).toBe(false);
    expect(hasImapConfiguration({ IMAP_USER: '' })).toBe(true);
    expect(hasImapConfiguration({ GMAIL_APP_PASSWORD: 'synthetic' })).toBe(true);
    expect(() => imapConfigFromEnv({ IMAP_USER: 'incomplete', GMAIL_APP_PASSWORD: 'stale' })).toThrow('Invalid IMAP');
  });
  it.each([
    { IMAP_TLS: 'false' }, { IMAP_TLS: 'plaintext' }, { IMAP_PORT: '0' }, { IMAP_PORT: '993junk' },
    { IMAP_PORT: '65536' }, { IMAP_HOST: 'https://secret@server' }, { IMAP_USER: 'bad\r\nuser' },
    { IMAP_READ_ONLY: 'perhaps' }, { IMAP_PASSWORD_ENV: 'OTHER' },
    { IMAP_PASSWORD_SOPS_FILE: '/tmp/secrets.env', IMAP_PASSWORD_SOPS_KEY: 'PASSWORD' },
  ])('rejects unsafe or ambiguous configuration without echoing input: %j', extra => {
    expect(() => imapConfigFromEnv({ ...env, ...extra })).toThrow('Invalid IMAP configuration');
  });
  it('validates per-account configuration and never exposes malformed values', () => {
    expect(() => validateImapConfig({ host: 'synthetic-secret@host' })).toThrow(/^Invalid IMAP configuration;/);
    expect(() => validateImapConfig({ ...imapConfigFromEnv(env), preset: 'gmail' })).toThrow('Invalid IMAP');
    expect(() => validateImapConfig({ ...imapConfigFromEnv(env), tls: 'none' })).toThrow('Invalid IMAP');
  });
  it('resolves an explicit environment reference without trimming meaningful spaces', async () => {
    await expect(resolveImapSecret({ kind: 'env', name: 'OTHER' }, { OTHER: ' synthetic ' })).resolves.toBe(' synthetic ');
    await expect(resolveImapSecret({ kind: 'env', name: 'OTHER' }, {})).rejects.toThrow('missing, unsafe, revoked or invalid');
    await expect(resolveImapSecret({ kind: 'env', name: 'OTHER' }, { OTHER: 'bad\nvalue' })).rejects.toThrow('missing, unsafe, revoked or invalid');
  });
  it('decrypts only the selected SOPS key with bounded execFile and no shell', async () => {
    vi.mocked(execFile).mockImplementation((...args: unknown[]) => {
      const callback = args.at(-1) as (error: Error | null, stdout: string) => void;
      callback(null, ' synthetic-password \n');
      return {} as ReturnType<typeof execFile>;
    });
    const config = imapConfigFromEnv({ IMAP_HOST: env.IMAP_HOST, IMAP_USER: env.IMAP_USER,
      IMAP_PASSWORD_SOPS_FILE: sopsPath, IMAP_PASSWORD_SOPS_KEY: 'MAIL_PASSWORD' });
    await expect(resolveImapSecret(config.password, {})).resolves.toBe(' synthetic-password ');
    expect(execFile).toHaveBeenCalledWith('sops', ['--decrypt', '--input-type', 'dotenv', '--extract', '["MAIL_PASSWORD"]', sopsPath],
      expect.objectContaining({ timeout: 15000, maxBuffer: 65536, env: { PATH: '/usr/bin:/bin' } }), expect.any(Function));
  });
  it('does not expose SOPS stderr, command output or error causes', async () => {
    vi.mocked(execFile).mockImplementation((...args: unknown[]) => {
      const callback = args.at(-1) as (error: Error | null, stdout: string) => void;
      callback(Object.assign(new Error('synthetic-secret'), { stderr: 'synthetic-secret' }), 'synthetic-secret');
      return {} as ReturnType<typeof execFile>;
    });
    try { await resolveImapSecret({ kind: 'sops', path: sopsPath, key: 'PASSWORD' }); }
    catch (error) {
      expect(String(error)).toBe('Error: Secret source is missing, unsafe, revoked or invalid');
      expect(error).not.toHaveProperty('cause');
      expect(error).not.toHaveProperty('stderr');
    }
  });
});
