import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultDataDirectory } from '../config.js';
import { assertPrivateStatePath, prepareArchiveState, writePrivateFile } from './private-state.js';

let temp: string;
let oldMask: number;
beforeEach(() => {
  oldMask = process.umask(0o022);
  temp = mkdtempSync(join(tmpdir(), 'intentmail-private-'));
});
afterEach(() => {
  process.umask(oldMask);
  vi.unstubAllEnvs();
  rmSync(temp, { recursive: true, force: true });
});
const mode = (path: string) => statSync(path).mode & 0o777;

describe('private archive paths', () => {
  it('defaults to a dedicated XDG/home directory, independent of the checkout', () => {
    expect(defaultDataDirectory({}, '/home/operator')).toBe('/home/operator/.local/share/intentmail');
    expect(defaultDataDirectory({ XDG_DATA_HOME: '/private/data' }, '/home/operator')).toBe('/private/data/intentmail');
    expect(() => defaultDataDirectory({ XDG_DATA_HOME: './data' })).toThrow('absolute');
  });

  it('creates database, blob and index state privately under a permissive caller mask', () => {
    const root = join(temp, 'archive');
    const file = prepareArchiveState(join(root, 'mail.db'));
    writePrivateFile(join(root, 'blobs', 'message.eml'), 'synthetic original');
    writePrivateFile(join(root, 'indexes', 'vectors.bin'), Buffer.from([1, 2, 3]));
    for (const dir of [root, join(root, 'blobs'), join(root, 'indexes')]) expect(mode(dir)).toBe(0o700);
    for (const name of [file, join(root, 'blobs', 'message.eml'), join(root, 'indexes', 'vectors.bin')]) expect(mode(name)).toBe(0o600);
    expect(process.umask() & 0o077).toBe(0o077);
  });

  it.each(['directory', 'worktree-file', 'bare'])('refuses %s Git repositories before creating state', (kind) => {
    const repo = join(temp, 'repo');
    mkdirSync(repo, { mode: 0o700 });
    if (kind === 'directory') mkdirSync(join(repo, '.git'));
    else if (kind === 'worktree-file') writeFileSync(join(repo, '.git'), 'gitdir: /synthetic/worktree');
    else {
      writeFileSync(join(repo, 'HEAD'), 'ref: refs/heads/main');
      mkdirSync(join(repo, 'objects')); mkdirSync(join(repo, 'refs'));
    }
    expect(() => prepareArchiveState(join(repo, 'ignored', 'archive', 'mail.db'))).toThrow('outside Git');
    expect(existsSync(join(repo, 'ignored'))).toBe(false);
  });

  it('rejects a symlinked ancestor without writing through it', () => {
    const target = join(temp, 'target'); mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, join(temp, 'link'));
    expect(() => prepareArchiveState(join(temp, 'link', 'new', 'mail.db'))).toThrow('symlink');
    expect(existsSync(join(target, 'new'))).toBe(false);
  });

  it.each(['', '-wal', '-shm', '-journal'])('rejects a dangling %s symlink before creating the database', (suffix) => {
    const file = join(temp, 'mail.db');
    symlinkSync(join(temp, 'missing-target'), file + suffix);
    expect(() => prepareArchiveState(file)).toThrow('symlink');
    expect(existsSync(join(temp, 'missing-target'))).toBe(false);
    expect(existsSync(join(temp, 'blobs'))).toBe(false);
  });

  it('rejects hard-linked files without truncating their contents', () => {
    const original = join(temp, 'original'); writePrivateFile(original, 'must survive');
    linkSync(original, join(temp, 'mail.db'));
    expect(() => prepareArchiveState(join(temp, 'mail.db'))).toThrow('one link');
    expect(() => writePrivateFile(join(temp, 'mail.db'), 'replacement')).toThrow('one link');
    expect(readFileSync(original, 'utf8')).toBe('must survive');
  });

  it('refuses a public existing state directory without changing its permissions', () => {
    const root = join(temp, 'shared'); mkdirSync(root, { mode: 0o755 });
    expect(() => prepareArchiveState(join(root, 'mail.db'))).toThrow('0700');
    expect(mode(root)).toBe(0o755);
    expect(existsSync(join(root, 'mail.db'))).toBe(false);
  });

  it('refuses public existing database/sidecar files before altering the archive', () => {
    const file = join(temp, 'mail.db'); writeFileSync(file + '-wal', 'old data', { mode: 0o644 });
    expect(() => prepareArchiveState(file)).toThrow('0600');
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(file + '-wal', 'utf8')).toBe('old data');
  });

  it('rejects shared writable ancestors even with a private child', () => {
    const shared = join(temp, 'shared'); mkdirSync(shared); chmodSync(shared, 0o777);
    const root = join(shared, 'private'); mkdirSync(root, { mode: 0o700 });
    expect(() => prepareArchiveState(join(root, 'mail.db'))).toThrow('shared ancestor');
    expect(existsSync(join(root, 'mail.db'))).toBe(false);
  });

  it('safely replaces an owned private file and refuses symlink writes', () => {
    const file = join(temp, 'blobs', 'fixture');
    writePrivateFile(file, 'long original content'); writePrivateFile(file, 'short');
    expect(readFileSync(file, 'utf8')).toBe('short'); expect(mode(file)).toBe(0o600);
    symlinkSync(file, join(temp, 'alias'));
    expect(() => writePrivateFile(join(temp, 'alias'), 'attack')).toThrow('symlink');
    expect(readFileSync(file, 'utf8')).toBe('short');
  });

  it('rejects an unsafe blob directory before opening even a valid private database', () => {
    const file = join(temp, 'mail.db'); writePrivateFile(file, 'not opened');
    mkdirSync(join(temp, 'blobs'), { mode: 0o755 });
    expect(() => prepareArchiveState(file)).toThrow('0700');
    expect(readFileSync(file, 'utf8')).toBe('not opened');
  });
});

describe('real SQLite lifecycle', () => {
  it('keeps a live WAL and shared-memory file private and resumes after reopen', async () => {
    vi.resetModules();
    const file = join(temp, 'sqlite', 'mail.db'); vi.stubEnv('INTENTMAIL_DB_PATH', file);
    const { initDatabase, getDatabase, closeDatabase } = await import('./database.js');
    try {
      await initDatabase();
      getDatabase().exec("CREATE TABLE fixture (value TEXT); INSERT INTO fixture VALUES ('synthetic mail')");
      for (const suffix of ['', '-wal', '-shm']) {
        expect(existsSync(file + suffix)).toBe(true);
        expect(mode(file + suffix)).toBe(0o600);
      }
      expect(getDatabase().pragma('foreign_keys', { simple: true })).toBe(1);
      expect(getDatabase().pragma('temp_store', { simple: true })).toBe(2);
      closeDatabase(); await initDatabase();
      expect(getDatabase().prepare('SELECT value FROM fixture').get()).toEqual({ value: 'synthetic mail' });
    } finally { closeDatabase(); }
  });

  it('leaves no initialized singleton after failure and permits a safe retry', async () => {
    vi.resetModules();
    const root = join(temp, 'public'); mkdirSync(root, { mode: 0o755 });
    vi.stubEnv('INTENTMAIL_DB_PATH', join(root, 'mail.db'));
    const { initDatabase, isDatabaseOpen, closeDatabase } = await import('./database.js');
    try {
      await expect(initDatabase()).rejects.toThrow('0700'); expect(isDatabaseOpen()).toBe(false);
      expect(existsSync(join(root, 'mail.db'))).toBe(false);
      chmodSync(root, 0o700); await initDatabase(); expect(isDatabaseOpen()).toBe(true);
    } finally { closeDatabase(); }
  });

  it('rejects unsafe restored files before SQLite can touch them', async () => {
    vi.resetModules();
    const file = join(temp, 'mail.db'); writeFileSync(file, 'private fixture', { mode: 0o644 });
    vi.stubEnv('INTENTMAIL_DB_PATH', file);
    const { initDatabase, isDatabaseOpen } = await import('./database.js');
    await expect(initDatabase()).rejects.toThrow('0600'); expect(isDatabaseOpen()).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('private fixture');
    expect(() => assertPrivateStatePath(file)).toThrow('0600');
  });
});
