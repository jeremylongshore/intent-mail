import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, statSync, symlinkSync, linkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { acquireArchiveFileLock } from './file-lock.js';

const root = mkdtempSync(join(tmpdir(), 'intentmail-lock-'));
const children = new Set<ChildProcess>();
const releases = new Set<() => void>();
function child(mode: string, path: string) {
  const result = fork('tests/helpers/archive-lock-worker.ts', [mode, path], {
    execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { PATH: process.env.PATH, HOME: root, INTENTMAIL_DB_PATH: join(root, 'mail.db') },
  });
  children.add(result); return result;
}
async function message(process: ChildProcess) {
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 10000);
  try { return (await once(process, 'message', { signal: controller.signal }))[0]; }
  finally { clearTimeout(timer); }
}
afterEach(async () => {
  for (const release of releases) release(); releases.clear();
  for (const process of children) if (process.exitCode === null && process.signalCode === null) {
    const exited = once(process, 'exit'); process.kill('SIGKILL'); await exited;
  }
  children.clear();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('archive kernel lock', () => {
  it('keeps the lock after the helper exits and excludes independent descriptors and processes', async () => {
    const path = join(root, 'shared.lock'); const release = await acquireArchiveFileLock(path, 0); releases.add(release);
    const inode = statSync(path).ino;
    expect(statSync(path).mode & 0o777).toBe(0o600);
    await expect(acquireArchiveFileLock(path, 0)).rejects.toMatchObject({ code: 'ARCHIVE_LOCK_UNAVAILABLE' });
    expect(await message(child('probe', path))).toEqual({ kind: 'failed', code: 'ARCHIVE_LOCK_UNAVAILABLE' });
    release(); release();
    const next = await acquireArchiveFileLock(path, 0); releases.add(next); next();
    expect(statSync(path).ino).toBe(inode);
    expect(await message(child('probe', path))).toEqual({ kind: 'held' });
  });

  it('releases a killed holder without stale-owner recovery or lock-file replacement', async () => {
    const path = join(root, 'crash.lock'); const holder = child('lock', path);
    expect(await message(holder)).toEqual({ kind: 'held' });
    await expect(acquireArchiveFileLock(path, 0)).rejects.toMatchObject({ code: 'ARCHIVE_LOCK_UNAVAILABLE' });
    const inode = statSync(path).ino; const exited = once(holder, 'exit'); holder.kill('SIGKILL'); await exited;
    const release = await acquireArchiveFileLock(path, 0); releases.add(release);
    expect(statSync(path).ino).toBe(inode);
  });

  it('refuses unsafe files and invalid deadlines without following links', async () => {
    const target = join(root, 'target'); writeFileSync(target, 'private fixture', { mode: 0o600 });
    const symlink = join(root, 'link'); symlinkSync(target, symlink);
    await expect(acquireArchiveFileLock(symlink, 0)).rejects.toMatchObject({ code: 'UNSAFE_STATE_PATH' });
    const hardlink = join(root, 'hardlink'); linkSync(target, hardlink);
    await expect(acquireArchiveFileLock(hardlink, 0)).rejects.toMatchObject({ code: 'UNSAFE_STATE_PATH' });
    const publicFile = join(root, 'public'); writeFileSync(publicFile, '', { mode: 0o644 });
    // Another test may have installed the process-wide private creation mask.
    const { chmodSync } = await import('node:fs'); chmodSync(publicFile, 0o644);
    await expect(acquireArchiveFileLock(publicFile, 0)).rejects.toMatchObject({ code: 'UNSAFE_STATE_PATH' });
    for (const timeout of [-1, 0.1, 31, NaN]) await expect(acquireArchiveFileLock(join(root, 'invalid'), timeout)).rejects.toThrow('Invalid lock wait');
  });
});
