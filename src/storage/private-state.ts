/** Private POSIX storage shared by database, derived indexes and mail artifacts. */
import {
  constants, closeSync, existsSync, fstatSync, ftruncateSync, lstatSync,
  mkdirSync, openSync, readSync, writeFileSync, type Stats,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, parse, resolve, sep } from 'node:path';
import { StorageError } from '../types/storage.js';

function unsafe(message: string): never {
  throw new StorageError(message, 'UNSAFE_STATE_PATH');
}

function statIfPresent(path: string): Stats | undefined {
  try { return lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Inspect every component before creating anything, including dangling links. */
export function assertSafeStatePath(path: string): string {
  const absolute = resolve(path);
  let current = parse(absolute).root;
  for (const part of ['', ...absolute.slice(current.length).split(sep)]) {
    if (part) current = join(current, part);
    const stat = statIfPresent(current);
    if (stat?.isSymbolicLink()) unsafe(`Private state cannot use a symlink: ${current}`);
    if (stat?.isDirectory()) {
      if (statIfPresent(join(current, '.git')) ||
          (existsSync(join(current, 'HEAD')) && existsSync(join(current, 'objects')) && existsSync(join(current, 'refs')))) {
        unsafe(`Private state must be outside Git repositories: ${current}`);
      }
      // Sticky shared roots such as /tmp are safe with a private owned child.
      if ((stat.mode & 0o022) && !(stat.mode & 0o1000)) {
        unsafe(`Private state has a writable shared ancestor: ${current}`);
      }
    } else if (stat && current !== absolute) {
      unsafe(`Private state ancestor is not a directory: ${current}`);
    }
  }
  return absolute;
}

function assertPrivate(stat: Stats, path: string, directory: boolean): void {
  const uid = process.getuid?.();
  if (uid === undefined) unsafe('Private state requires POSIX ownership and permissions');
  if (stat.uid !== uid || (stat.mode & 0o7777) !== (directory ? 0o700 : 0o600)) {
    unsafe(`Private state must be owned by the current user with ${directory ? '0700' : '0600'} permissions: ${path}`);
  }
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) {
    unsafe(`Private state must be a ${directory ? 'directory' : 'regular file with one link'}: ${path}`);
  }
}

/** Fail closed for unsafe existing objects; never chmod a user's existing directory. */
export function assertPrivateStatePath(path: string, directory = false): string {
  const absolute = assertSafeStatePath(path);
  const stat = statIfPresent(absolute);
  if (stat) assertPrivate(stat, absolute, directory);
  return absolute;
}

export function preparePrivateDirectory(path: string): string {
  const absolute = assertPrivateStatePath(path, true);
  mkdirSync(absolute, { recursive: true, mode: 0o700 });
  assertPrivateStatePath(absolute, true);
  return absolute;
}

/** Native libraries create sidecars asynchronously; retain this restrictive process mask. */
export function usePrivateCreationMask(): void {
  process.umask(process.umask() | 0o077);
}

/** Open without truncating until the descriptor itself has passed ownership/link checks. */
function openPrivateFile(path: string): number {
  const absolute = assertPrivateStatePath(path);
  preparePrivateDirectory(dirname(absolute));
  let fd: number;
  try {
    fd = openSync(absolute, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    fd = openSync(absolute, constants.O_RDWR | constants.O_NOFOLLOW);
  }
  try { assertPrivate(fstatSync(fd), absolute, false); }
  catch (error) { closeSync(fd); throw error; }
  return fd;
}

export function preparePrivateFile(path: string): string {
  const fd = openPrivateFile(path);
  closeSync(fd);
  return resolve(path);
}

export function writePrivateFile(path: string, content: string | Buffer): void {
  const fd = openPrivateFile(path);
  try {
    ftruncateSync(fd, 0);
    writeFileSync(fd, content);
  } finally { closeSync(fd); }
}

export function prepareArchiveState(databasePath: string): string {
  const file = resolve(databasePath);
  const root = dirname(file);
  const directories = [root, join(root, 'blobs'), join(root, 'indexes')];
  // Complete preflight before any database/directory creation.
  for (const dir of directories) assertPrivateStatePath(dir, true);
  for (const suffix of ['', '-wal', '-shm', '-journal']) assertPrivateStatePath(file + suffix);
  usePrivateCreationMask();
  for (const dir of directories) preparePrivateDirectory(dir);
  return preparePrivateFile(file);
}

export function hashPrivateFile(path: string): { sha256: string; bytes: number } {
  const fd = openSync(assertPrivateStatePath(path), constants.O_RDONLY | constants.O_NOFOLLOW);
  const digest = createHash('sha256'); let bytes = 0;
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    for (;;) { const length = readSync(fd, chunk, 0, chunk.length, null); if (!length) break; digest.update(chunk.subarray(0, length)); bytes += length; }
  } finally { closeSync(fd); }
  return { sha256: digest.digest('hex'), bytes };
}
