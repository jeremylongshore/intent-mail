import { afterAll, describe, expect, it } from 'vitest';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAccessTokenFile, writeAccessTokenFile } from './credential-file.js';

const root = mkdtempSync(join(tmpdir(), 'intentmail-credential-'));
const token = `im1_${'a'.repeat(43)}`;
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('private credential files', () => {
  it('creates a new 0600 file and refuses overwriting it', () => {
    const path = join(root, 'private', 'credential');
    writeAccessTokenFile(path, token);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(root, 'private')).mode & 0o777).toBe(0o700);
    expect(readAccessTokenFile(path)).toBe(token);
    expect(() => writeAccessTokenFile(path, `im1_${'b'.repeat(43)}`)).toThrow();
    chmodSync(path, 0o400); expect(readAccessTokenFile(path)).toBe(token);
  });
  it('rejects Git paths, symlinks, hardlinks and public permissions without changing them', () => {
    const git = join(root, 'repo'); mkdirSync(git, { mode: 0o700 }); mkdirSync(join(git, '.git'));
    expect(() => writeAccessTokenFile(join(git, 'credential'), token)).toThrow('outside Git');
    const path = join(root, 'owned'); writeAccessTokenFile(path, token);
    const alias = join(root, 'alias'); symlinkSync(path, alias);
    expect(() => readAccessTokenFile(alias)).toThrow('Invalid credential file');
    const hard = join(root, 'hard'); linkSync(path, hard);
    expect(() => readAccessTokenFile(hard)).toThrow('Invalid credential file');
    const publicPath = join(root, 'public'); writeFileSync(publicPath, token, { mode: 0o600 }); chmodSync(publicPath, 0o644);
    expect(() => readAccessTokenFile(publicPath)).toThrow('Invalid credential file');
    expect(statSync(publicPath).mode & 0o777).toBe(0o644);
    expect(readFileSync(publicPath, 'utf8')).toBe(token);
  });
  it('rejects excessive sizes, malformed content, extra lines and empty credentials', () => {
    const path = join(root, 'invalid');
    for (const value of ['', 'arbitrary', `${token}\nextra`, `${token}\r\n`, `${token} `, 'a'.repeat(129)]) {
      writeFileSync(path, value, { mode: 0o600 });
      expect(() => readAccessTokenFile(path)).toThrow('Invalid credential file');
    }
    expect(() => writeAccessTokenFile(join(root, 'bad-new'), 'bad')).toThrow('Invalid credential');
  });
});
