/** Immutable archive bytes. Temporary files never become database-visible artifacts. */
import { createHash, randomUUID } from 'node:crypto';
import { constants, openSync, closeSync, fstatSync, readSync, writeSync, fsyncSync, renameSync, unlinkSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { BLOBS_DIR } from '../config.js';
import { assertPrivateStatePath, preparePrivateDirectory } from './private-state.js';

export const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
export interface BlobReference { sha256: string; size: number }
export class BlobError extends Error {
  constructor(readonly code: 'BLOB_TOO_LARGE' | 'BLOB_TRUNCATED' | 'BLOB_INVALID' | 'BLOB_UNAVAILABLE' | 'BLOB_CORRUPT') {
    super(`Archive bytes unavailable (${code})`);
  }
}
const root = join(BLOBS_DIR, 'objects');
const staging = join(root, 'staging');
function validHash(hash: string): void { if (!/^[a-f0-9]{64}$/.test(hash)) throw new BlobError('BLOB_INVALID'); }
function validLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_ARCHIVE_BYTES) throw new RangeError('Invalid archive byte limit');
}
function location(hash: string): string { validHash(hash); return join(root, 'sha256', hash.slice(0, 2), hash.slice(2, 4), hash); }
function checkDirectories(hash: string): void {
  for (const path of [BLOBS_DIR, root, join(root, 'sha256'), join(root, 'sha256', hash.slice(0, 2)), dirname(location(hash))]) assertPrivateStatePath(path, true);
}
function syncDirectory(path: string): void {
  assertPrivateStatePath(path, true);
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function prepareDirectory(path: string): void {
  if (!existsSync(path)) {
    if (path !== BLOBS_DIR) prepareDirectory(dirname(path));
    preparePrivateDirectory(path);
    syncDirectory(path); syncDirectory(dirname(path));
  } else assertPrivateStatePath(path, true);
}
function openBlob(reference: BlobReference): number {
  validHash(reference.sha256);
  if (!Number.isSafeInteger(reference.size) || reference.size < 0 || reference.size > MAX_ARCHIVE_BYTES) throw new BlobError('BLOB_INVALID');
  let fd: number | undefined;
  try {
    checkDirectories(reference.sha256);
    const path = assertPrivateStatePath(location(reference.sha256));
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600) throw new BlobError('BLOB_UNAVAILABLE');
    if (stat.size !== reference.size) throw new BlobError('BLOB_CORRUPT');
    return fd;
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    if (error instanceof BlobError) throw error;
    throw new BlobError('BLOB_UNAVAILABLE');
  }
}

function nextChunk(iterator: AsyncIterator<Uint8Array> | Iterator<Uint8Array>, signal?: AbortSignal): Promise<IteratorResult<Uint8Array>> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => { signal?.removeEventListener('abort', abort); reject(signal?.reason); };
    signal?.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => { signal?.throwIfAborted(); return iterator.next(); }).then(result => {
      signal?.removeEventListener('abort', abort); resolve(result);
    }, error => { signal?.removeEventListener('abort', abort); reject(error); });
    if (signal?.aborted) abort();
  });
}

/** A descriptor is checked and hashed on every read; a stale DB pointer is never a completeness claim. */
export function readBlob(reference: BlobReference, check: () => void = () => undefined): Buffer {
  check();
  const fd = openBlob(reference);
  try {
    const bytes = Buffer.alloc(reference.size); let offset = 0;
    while (offset < bytes.length) {
      check();
      const count = readSync(fd, bytes, offset, Math.min(65536, bytes.length - offset), offset);
      if (!count) throw new BlobError('BLOB_CORRUPT');
      offset += count;
    }
    const extra = Buffer.alloc(1);
    if (readSync(fd, extra, 0, 1, offset) || createHash('sha256').update(bytes).digest('hex') !== reference.sha256) throw new BlobError('BLOB_CORRUPT');
    check(); return bytes;
  } finally { closeSync(fd); }
}

/** Stream into a private staging file, fsync bytes, atomically publish, then fsync its directories. */
export async function storeBlob(source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, options: {
  maxBytes?: number; expectedSize?: number; signal?: AbortSignal; check?: () => void;
  /** Synchronous callback must publish bytes and register references under one database writer lock. */
  commit?: (reference: BlobReference, publishBytes: () => void) => undefined;
} = {}): Promise<BlobReference> {
  const maxBytes = options.maxBytes ?? MAX_ARCHIVE_BYTES; validLimit(maxBytes);
  const expected = options.expectedSize;
  if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 0)) throw new BlobError('BLOB_INVALID');
  if (expected !== undefined && expected > maxBytes) throw new BlobError('BLOB_TOO_LARGE');
  const check = () => { options.signal?.throwIfAborted(); options.check?.(); };
  check(); prepareDirectory(staging);
  const temporary = join(staging, randomUUID() + '.partial');
  let fd: number | undefined;
  const iterator = Symbol.asyncIterator in source ? source[Symbol.asyncIterator]() : source[Symbol.iterator]();
  let finished = false;
  try {
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const digest = createHash('sha256'); let size = 0;
    for (;;) {
      const next = await nextChunk(iterator, options.signal);
      if (next.done) { finished = true; break; }
      const chunk = next.value;
      check();
      if (!(chunk instanceof Uint8Array)) throw new BlobError('BLOB_INVALID');
      if (chunk.byteLength > maxBytes - size) throw new BlobError('BLOB_TOO_LARGE');
      if (expected !== undefined && chunk.byteLength > expected - size) throw new BlobError('BLOB_TRUNCATED');
      let offset = 0;
      while (offset < chunk.byteLength) {
        check(); const written = writeSync(fd, chunk, offset, Math.min(65536, chunk.byteLength - offset));
        if (!written) throw new BlobError('BLOB_UNAVAILABLE'); offset += written;
      }
      digest.update(chunk); size += chunk.byteLength;
    }
    check();
    if (expected !== undefined && size !== expected) throw new BlobError('BLOB_TRUNCATED');
    fsyncSync(fd); closeSync(fd); fd = undefined;
    const reference = { sha256: digest.digest('hex'), size };
    const destination = location(reference.sha256); let published = false; let publishingAllowed = true;
    const publishBytes = () => {
      if (!publishingAllowed || published) throw new BlobError('BLOB_INVALID');
      prepareDirectory(dirname(destination)); check(); assertPrivateStatePath(destination);
      if (existsSync(destination)) {
        // A matching filename alone is not evidence that an existing object is intact.
        readBlob(reference, check); unlinkSync(temporary);
      } else renameSync(temporary, destination);
      syncDirectory(dirname(destination)); syncDirectory(staging); published = true;
    };
    try {
      if (options.commit) {
        if (options.commit(reference, publishBytes) !== undefined) throw new BlobError('BLOB_INVALID');
      } else publishBytes();
    } finally { publishingAllowed = false; }
    if (!published) throw new BlobError('BLOB_INVALID');
    check(); return reference;
  } finally {
    if (!finished) {
      // A stalled generator must not retain our descriptor or delay cancellation cleanup.
      try { void Promise.resolve(iterator.return?.()).catch(() => undefined); } catch { /* Source cleanup is best effort. */ }
    }
    if (fd !== undefined) closeSync(fd);
    // Cleanup must not replace the original failure. A leftover partial stays private and unreferenced.
    try { unlinkSync(temporary); } catch { /* Already published, or the filesystem refused cleanup. */ }
  }
}

/** Caller must hold the SQLite writer lock and prove there are no live references. */
export function removeBlobObject(sha256: string): boolean {
  checkDirectories(sha256); const target = assertPrivateStatePath(location(sha256));
  let removed = true;
  try { unlinkSync(target); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') removed = false; else throw error; }
  // Also fsync on retry after a crash between unlink and receipt commit.
  if (existsSync(dirname(target))) syncDirectory(dirname(target));
  return removed;
}
