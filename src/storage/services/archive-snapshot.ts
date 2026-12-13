/** Consistent local mail archive bundles for encrypted backup tooling. */
import { createHash, randomBytes } from 'node:crypto';
import { constants, closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readSync, readdirSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { getDatabase } from '../database.js';
import { DATA_DIR, DB_PATH } from '../../config.js';
import { readBlob, type BlobReference } from '../blob-store.js';
import { assertPrivateStatePath, preparePrivateDirectory } from '../private-state.js';

export interface ArchiveSnapshotManifest {
  format: 'intentmail-archive-snapshot-v1';
  state: 'complete' | 'staged';
  createdAt: string;
  database: { path: 'intentmail.db'; sha256: string; bytes: number; integrity: 'ok'; schemaVersion: number };
  blobs: Array<{ path: string; sha256: string; bytes: number }>;
  attachments: Array<{ id: number; path: string; sha256: string; bytes: number }>;
  counts: { accounts: number; messages: number; folders: number; cursors: number };
}

function writePrivate(path: string, bytes: Buffer): void {
  assertPrivateStatePath(dirname(path), true);
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fstatSync(fd);
    if (stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o600 || !stat.isFile() || stat.nlink !== 1) {
      throw new Error('Unsafe snapshot file');
    }
    let offset = 0;
    while (offset < bytes.length) {
      const count = writeSync(fd, bytes, offset, bytes.length - offset);
      if (count < 1) throw new Error('Snapshot write failed');
      offset += count;
    }
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

function copyPrivate(source: string, destination: string): { sha256: string; bytes: number } {
  const from = assertPrivateStatePath(source);
  let input: number | undefined; let output: number | undefined;
  const digest = createHash('sha256'); let bytes = 0;
  try {
    input = openSync(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const sourceStat = fstatSync(input);
    if (!sourceStat.isFile() || sourceStat.uid !== process.getuid?.() || (sourceStat.mode & 0o7777) !== 0o600 || sourceStat.nlink !== 1) {
      throw new Error('Unsafe attachment source');
    }
    output = openSync(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const outputStat = fstatSync(output);
    if (outputStat.uid !== process.getuid?.() || (outputStat.mode & 0o7777) !== 0o600 || outputStat.nlink !== 1) throw new Error('Unsafe snapshot artifact');
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const length = readSync(input, chunk, 0, chunk.length, null);
      if (!length) break;
      digest.update(chunk.subarray(0, length)); bytes += length;
      let offset = 0;
      while (offset < length) { const written = writeSync(output, chunk, offset, length - offset); if (written < 1) throw new Error('Snapshot copy failed'); offset += written; }
    }
    fsyncSync(output);
    return { sha256: digest.digest('hex'), bytes };
  } finally {
    if (output !== undefined) closeSync(output);
    if (input !== undefined) closeSync(input);
  }
}

function syncDirectory(path: string): void {
  const fd = openSync(assertPrivateStatePath(path, true), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function syncDirectoryTree(path: string): void {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.isDirectory()) syncDirectoryTree(join(path, entry.name));
  }
  syncDirectory(path);
}

function hashPrivateFile(path: string): { sha256: string; bytes: number } {
  const fd = openSync(assertPrivateStatePath(path), constants.O_RDONLY | constants.O_NOFOLLOW);
  const digest = createHash('sha256'); let bytes = 0;
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    for (;;) { const length = readSync(fd, chunk, 0, chunk.length, null); if (!length) break; digest.update(chunk.subarray(0, length)); bytes += length; }
  } finally { closeSync(fd); }
  return { sha256: digest.digest('hex'), bytes };
}

function snapshotBlobs(snapshot: Database.Database, destination: string): ArchiveSnapshotManifest['blobs'] {
  const refs = snapshot.prepare(`SELECT sha256, size_bytes AS bytes FROM archive_sources
    UNION SELECT sha256, size_bytes AS bytes FROM archive_parts WHERE sha256 IS NOT NULL ORDER BY sha256`).all() as Array<{ sha256: string; bytes: number | null }>;
  const unique = new Map<string, number>();
  for (const ref of refs) {
    if (!/^[a-f0-9]{64}$/.test(ref.sha256) || !Number.isSafeInteger(ref.bytes) || ref.bytes === null || ref.bytes < 0) {
      throw new Error('Archive contains an invalid blob reference');
    }
    const previous = unique.get(ref.sha256);
    if (previous !== undefined && previous !== ref.bytes) throw new Error('Conflicting archive blob sizes');
    unique.set(ref.sha256, ref.bytes);
  }
  return [...unique.entries()].map(([sha256, bytes]) => {
    const reference: BlobReference = { sha256, size: bytes };
    const content = readBlob(reference);
    const path = `blobs/sha256/${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}`;
    const output = join(destination, path);
    preparePrivateDirectory(dirname(output));
    writePrivate(output, content);
    return { path, sha256, bytes };
  });
}

/**
 * Snapshot SQLite and every referenced original/attachment while holding the DB
 * writer reservation, so purge cannot unlink a referenced blob mid-copy.
 * A staged tree has no complete manifest and is never returned as a backup.
 */
export async function createArchiveSnapshot(target: string, options: { onProgress?: (stage: 'database-copied' | 'artifacts-copied') => void } = {}): Promise<ArchiveSnapshotManifest> {
  const output = resolve(target);
  if (output === resolve(DATA_DIR) || output.startsWith(`${resolve(DATA_DIR)}/`) || resolve(DATA_DIR).startsWith(`${output}/`)) {
    throw new Error('Snapshot destination must be outside the live archive directory');
  }
  if (existsSync(output)) throw new Error('Snapshot destination already exists');
  preparePrivateDirectory(dirname(output));
  mkdirSync(output, { mode: 0o700 }); // Exclusive path reservation: never overwrite a pre-existing destination.
  assertPrivateStatePath(output, true);
  const staging = output;
  const live = getDatabase();
  if (live.inTransaction) { rmSync(staging, { recursive: true, force: true }); throw new Error('Snapshot cannot start inside another transaction'); }
  let manifest: ArchiveSnapshotManifest | undefined;
  try {
    live.exec('BEGIN IMMEDIATE');
    try {
      const databasePath = join(staging, 'intentmail.db');
      // better-sqlite3 cannot back up the same connection while it owns a write
      // transaction. Keep the writer reservation on live and back up a separate
      // read-only connection, which sees the committed state while other writers wait.
      const source = new Database(DB_PATH, { readonly: true, fileMustExist: true });
      try { await source.backup(databasePath); } finally { source.close(); }
      assertPrivateStatePath(databasePath);
      options.onProgress?.('database-copied');
      const snapshot = new Database(databasePath);
      try {
        const integrity = snapshot.pragma('integrity_check', { simple: true }) as string;
        if (integrity !== 'ok' || (snapshot.pragma('foreign_key_check') as unknown[]).length !== 0) throw new Error('Snapshot database integrity check failed');
        const blobDir = join(staging, 'blobs', 'sha256'); preparePrivateDirectory(blobDir);
        const blobs = snapshotBlobs(snapshot, staging);
        const attachments = (snapshot.prepare('SELECT id, local_path AS sourcePath, size_bytes AS expectedBytes FROM attachments WHERE local_path IS NOT NULL ORDER BY id').all() as Array<{ id: number; sourcePath: string; expectedBytes: number }>).map(row => {
          const path = `attachments/${row.id}`;
          preparePrivateDirectory(join(staging, 'attachments'));
          const copied = copyPrivate(row.sourcePath, join(staging, path));
          if (copied.bytes !== row.expectedBytes) throw new Error(`Attachment ${row.id} size does not match its archive record`);
          return { id: row.id, path, ...copied };
        });
        options.onProgress?.('artifacts-copied');
        const database = hashPrivateFile(databasePath);
        const digest = database.sha256;
        manifest = { format: 'intentmail-archive-snapshot-v1', state: 'staged', createdAt: new Date().toISOString(),
          database: { path: 'intentmail.db', sha256: digest, bytes: database.bytes, integrity: 'ok',
            schemaVersion: (snapshot.prepare('SELECT COALESCE(MAX(version),0) AS version FROM migrations').get() as { version: number }).version },
          blobs, attachments, counts: {
            accounts: (snapshot.prepare('SELECT COUNT(*) AS count FROM accounts').get() as { count: number }).count,
            messages: (snapshot.prepare('SELECT COUNT(*) AS count FROM emails').get() as { count: number }).count,
            folders: (snapshot.prepare('SELECT COUNT(*) AS count FROM mail_folders').get() as { count: number }).count,
            cursors: (snapshot.prepare('SELECT COUNT(*) AS count FROM sync_cursors').get() as { count: number }).count,
          } };
      } finally { snapshot.close(); }
      if (!manifest) throw new Error('Snapshot manifest was not produced');
      writePrivate(join(staging, 'manifest.json'), Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
      syncDirectoryTree(staging);
    } finally { live.exec('ROLLBACK'); }
    if (!manifest) throw new Error('Snapshot manifest was not produced');
    const completeManifest = { ...manifest, state: 'complete' as const };
    const temporaryManifest = join(output, `manifest.publish-${randomBytes(8).toString('hex')}.tmp`);
    writePrivate(temporaryManifest, Buffer.from(`${JSON.stringify(completeManifest, null, 2)}\n`));
    renameSync(temporaryManifest, join(output, 'manifest.json'));
    syncDirectory(output);
    return completeManifest;
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}
