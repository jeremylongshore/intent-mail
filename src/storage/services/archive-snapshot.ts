/** Consistent local mail archive bundles for encrypted backup tooling. */
import { createHash, randomBytes } from 'node:crypto';
import { constants, closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, mkdtempSync, readFileSync, openSync, readSync, readdirSync, renameSync, rmSync, writeSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { assertRestoreSchema } from '../migrations.js';
import { attachmentCachePath } from './attachment-cache.js';
import Database from 'better-sqlite3';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { getDatabase } from '../database.js';
import { DATA_DIR, DB_PATH } from '../../config.js';
import { readBlob, type BlobReference } from '../blob-store.js';
import { assertPrivateStatePath, hashPrivateFile, preparePrivateDirectory } from '../private-state.js';

export interface ArchiveSnapshotManifest {
  format: 'intentmail-archive-snapshot-v1';
  state: 'complete' | 'staged';
  createdAt: string;
  database: { path: 'intentmail.db'; sha256: string; bytes: number; integrity: 'ok'; schemaVersion: number };
  blobs: Array<{ path: string; sha256: string; bytes: number }>;
  attachments: Array<{ id: number; path: string; sha256: string; bytes: number }>;
  counts: { accounts: number; messages: number; folders: number; cursors: number; attachmentRecords: number };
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

function referencedBlobs(snapshot: Database.Database) {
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
  return unique;
}

function snapshotBlobs(snapshot: Database.Database, destination: string): ArchiveSnapshotManifest['blobs'] {
  return [...referencedBlobs(snapshot)].map(([sha256, bytes]) => {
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
            attachmentRecords: snapshot.prepare('SELECT COUNT(*) FROM attachments').pluck().get() as number,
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

const natural = z.number().int().nonnegative().safe();
const artifact = z.object({ path: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/), bytes: natural });
const snapshotManifest = z.object({
  format: z.literal('intentmail-archive-snapshot-v1'), state: z.literal('complete'), createdAt: z.string().datetime(),
  database: artifact.extend({ path: z.literal('intentmail.db'), schemaVersion: natural, integrity: z.literal('ok') }),
  blobs: z.array(artifact), attachments: z.array(artifact.extend({ id: natural.positive() })),
  counts: z.object({ accounts: natural, messages: natural, folders: natural, cursors: natural, attachmentRecords: natural.optional() }),
});

/** Verify a decrypted bundle without opening its database in place or accessing live state. */
export function verifyArchiveSnapshot(directory: string) {
  return inspectSnapshot(directory);
}

function inspectSnapshot(directory: string, restoreTo?: string) {
  const started = performance.now();
  const source = assertPrivateStatePath(directory, true);
  const databaseFiles = readdirSync(source).filter(name => name.startsWith('intentmail.db-'));
  if (databaseFiles.length) throw new Error('Snapshot contains unexpected SQLite sidecars');
  const encoded = readFileSync(assertPrivateStatePath(join(source, 'manifest.json')));
  const manifest = snapshotManifest.parse(JSON.parse(encoded.toString('utf8')));
  const temp = mkdtempSync(join(tmpdir(), 'intentmail-verify-'));
  try {
    const databasePath = restoreTo ? join(restoreTo, '.restoring.db') : join(temp, 'intentmail.db');
    const copied = copyPrivate(join(source, manifest.database.path), databasePath);
    if (copied.sha256 !== manifest.database.sha256 || copied.bytes !== manifest.database.bytes) throw new Error('Snapshot database digest mismatch');
    const db = new Database(databasePath, { readonly: !restoreTo, fileMustExist: true });
    try {
      const scalar = (sql: string) => db.prepare(sql).pluck().get();
      if (db.pragma('integrity_check', { simple: true }) !== 'ok' || (db.pragma('foreign_key_check') as unknown[]).length ||
          scalar('SELECT COALESCE(MAX(version),0) FROM migrations') !== manifest.database.schemaVersion) throw new Error('Snapshot schema or integrity mismatch');
      const tables = { accounts: 'accounts', messages: 'emails', folders: 'mail_folders', cursors: 'sync_cursors' } as const;
      for (const key of Object.keys(tables) as Array<keyof typeof tables>) {
        if (scalar(`SELECT COUNT(*) FROM ${tables[key]}`) !== manifest.counts[key]) throw new Error('Snapshot count mismatch');
      }
      const attachmentRecords = db.prepare('SELECT COUNT(*) FROM attachments').pluck().get() as number;
      if (manifest.counts.attachmentRecords !== undefined && manifest.counts.attachmentRecords !== attachmentRecords) {
        throw new Error('Snapshot attachment record count mismatch');
      }
      const verifyArtifact = (entry: z.infer<typeof artifact>, path: string, bytes: number | undefined, output?: string) => {
        if (entry.path !== path || entry.bytes !== bytes) throw new Error('Snapshot artifact reference mismatch');
        if (output) preparePrivateDirectory(dirname(output));
        const actual = output ? copyPrivate(join(source, path), output) : hashPrivateFile(join(source, path));
        if (actual.bytes !== bytes || actual.sha256 !== entry.sha256) throw new Error('Snapshot artifact digest mismatch');
      };
      const blobs = referencedBlobs(db);
      for (const entry of manifest.blobs) {
        const sha = entry.sha256;
        verifyArtifact(entry, `blobs/sha256/${sha.slice(0, 2)}/${sha.slice(2, 4)}/${sha}`, blobs.get(sha),
          restoreTo && join(restoreTo, 'blobs', 'objects', 'sha256', sha.slice(0, 2), sha.slice(2, 4), sha));
        blobs.delete(sha);
      }
      const rows = db.prepare('SELECT id, filename, size_bytes FROM attachments WHERE local_path IS NOT NULL').all() as Array<{ id: number; filename: string; size_bytes: number }>;
      const attachments = new Map(rows.map(row => [row.id, row]));
      for (const entry of manifest.attachments) {
        const row = attachments.get(entry.id);
        const output = restoreTo && row ? attachmentCachePath(restoreTo, entry.id, row.filename) : undefined;
        verifyArtifact(entry, `attachments/${entry.id}`, row?.size_bytes, output);
        attachments.delete(entry.id);
      }
      if (blobs.size || attachments.size) throw new Error('Snapshot manifest omits referenced artifacts');
      if (restoreTo) {
        assertRestoreSchema(db);
        db.pragma('journal_mode = DELETE');
        db.pragma('synchronous = FULL');
        db.transaction(() => {
          const relocate = db.prepare('UPDATE attachments SET local_path=? WHERE id=?');
          for (const row of rows) relocate.run(attachmentCachePath(restoreTo, row.id, row.filename), row.id);
          db.exec(`INSERT INTO emails_fts(emails_fts) VALUES('rebuild');
            INSERT INTO emails_fts(emails_fts,rank) VALUES('integrity-check',1);
            DELETE FROM attachment_text_fts;
            INSERT INTO attachment_text_fts(rowid,attachment_id,email_id,extracted_text)
              SELECT id,id,email_id,extracted_text FROM attachments
              WHERE text_extraction_status='indexed' AND extracted_text IS NOT NULL;`);
        })();
        if (db.pragma('integrity_check', { simple: true }) !== 'ok' || (db.pragma('foreign_key_check') as unknown[]).length) {
          throw new Error('Restored archive integrity check failed');
        }
      }
      return { state: restoreTo ? 'restored' : 'verified', snapshotTime: manifest.createdAt, manifestSha256: createHash('sha256').update(encoded).digest('hex'),
        databaseSha256: copied.sha256, counts: { ...manifest.counts, attachmentRecords }, blobs: manifest.blobs.length, attachments: manifest.attachments.length,
        elapsedMs: Math.ceil(performance.now() - started) };
    } finally { db.close(); }
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

/** Reserve a fresh offline destination. Publish the database only after restoring every object. */
export function restoreArchiveSnapshot(directory: string, destination: string) {
  const target = resolve(destination);
  const source = resolve(directory);
  if (target === source || target.startsWith(source + '/') || target === resolve(DATA_DIR) || target.startsWith(resolve(DATA_DIR) + '/')) {
    throw new Error('Restore destination must be outside the snapshot and live archive');
  }
  const parent = preparePrivateDirectory(dirname(target));
  mkdirSync(target, { mode: 0o700 });
  try {
    const receipt = inspectSnapshot(source, target);
    syncDirectoryTree(target);
    renameSync(join(target, '.restoring.db'), join(target, 'intentmail.db'));
    syncDirectory(target);
    syncDirectory(parent);
    return receipt;
  } catch (error) {
    rmSync(target, { recursive: true, force: true });
    throw error;
  }
}

/** Recover the database for a specified older schema into a new private directory. */
export function restorePreUpgradeDatabase(manifestFile: string, destination: string, expectedVersion: number) {
  const manifestPath = assertPrivateStatePath(manifestFile);
  const source = manifestPath.slice(0, -'.json'.length);
  if (!manifestPath.endsWith('.db.json')) throw new Error('Expected a pre-upgrade snapshot manifest');
  const manifest = z.object({ version: z.literal(1), createdAt: z.string().datetime(), fromVersion: natural.positive(),
    toVersion: natural.positive(), integrity: z.literal('ok'), databaseSnapshot: z.string(), databaseSha256: z.string().regex(/^[a-f0-9]{64}$/).optional() })
    .parse(JSON.parse(readFileSync(manifestPath, 'utf8')));
  if (manifest.fromVersion !== expectedVersion || manifest.toVersion <= expectedVersion ||
      basename(source) !== basename(manifest.databaseSnapshot)) throw new Error('Pre-upgrade snapshot version or filename mismatch');
  // The manifest can be relocated. Only use its sibling DB, never the recorded absolute source path.
  if (readdirSync(dirname(source)).some(file => file.startsWith(basename(source) + '-'))) throw new Error('Unexpected pre-upgrade database sidecars');
  const target = resolve(destination);
  if (target === DATA_DIR || target.startsWith(DATA_DIR + '/')) throw new Error('Rollback destination must be outside the live archive');
  const parent = preparePrivateDirectory(dirname(target));
  mkdirSync(target, { mode: 0o700 });
  try {
    const staged = join(target, '.rollback.db');
    const copied = copyPrivate(source, staged);
    if (manifest.databaseSha256 && copied.sha256 !== manifest.databaseSha256) throw new Error('Pre-upgrade snapshot digest mismatch');
    const db = new Database(staged, { readonly: true, fileMustExist: true });
    try {
      assertRestoreSchema(db, expectedVersion);
      if (db.pragma('integrity_check', { simple: true }) !== 'ok' || (db.pragma('foreign_key_check') as unknown[]).length) {
        throw new Error('Rollback database integrity check failed');
      }
    } finally { db.close(); }
    renameSync(staged, join(target, 'intentmail.db'));
    syncDirectory(target);
    syncDirectory(parent);
    return { state: 'restored', scope: 'database-only', schemaVersion: expectedVersion, snapshotTime: manifest.createdAt,
      databaseSha256: copied.sha256, bytes: copied.bytes };
  } catch (error) {
    rmSync(target, { recursive: true, force: true });
    throw error;
  }
}
