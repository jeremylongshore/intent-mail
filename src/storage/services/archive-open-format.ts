/** Private, provider-neutral exports of verified RFC 5322 originals. */
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { readFileSync, statSync, readdirSync, existsSync } from 'node:fs';
import { simpleParser } from 'mailparser';
import { EXPORTS_DIR } from '../../config.js';
import { MAX_ARCHIVE_BYTES } from '../blob-store.js';
import { requireAccess, requireAccount } from '../../security/access.js';
import { requireExportPolicy, requireIngestionPolicy } from '../../security/content-policy.js';
import { assertPrivateStatePath, preparePrivateDirectory, writePrivateFile } from '../private-state.js';
import { listSourceArchives, readOriginal, captureOriginal, captureArchivePart, commitSourceArchive } from './source-archive.js';
import { randomUUID } from 'node:crypto';
import { encodeMboxrdMessage } from '../mbox.js';
import { decodeMboxrd } from '../mbox.js';
import { runAccountSync } from '../../sync/account-lease.js';
import { upsertEmail, getEmailByProviderMessageId } from './email-storage.js';
import { upsertAttachmentsForEmail } from './attachment-storage.js';
import { getDatabase } from '../database.js';

export type OpenArchiveFormat = 'eml' | 'maildir' | 'mbox';
const MAX_SOURCES = 100_000;
const MAX_EXPORT_BYTES = 512 * 1024 * 1024;
export interface OpenArchiveManifest {
  schemaVersion: 1;
  format: OpenArchiveFormat;
  createdAt: string;
  accountId: number;
  accountIds?: number[];
  sources: Array<{ sourceId: number; sourceAccountId?: number; provider?: string; folderId: string; epoch: string; remoteId: string; sha256: string; size: number;
    provenance: string; file?: string; offset?: number; framedSize?: number;
    parts: Array<{ partId: string; sha256: string | null; size: number | null; availability: string }> }>;
  errors: Array<{ sourceId: number; code: string }>;
  coverage: { normalizedEmails: number; withoutPreservedSource: number; exportedOriginals: number };
}
function outputDirectory(path?: string): string {
  if (!path) return EXPORTS_DIR;
  const resolved = resolve(path); const rel = relative(resolve(EXPORTS_DIR), resolved);
  if (path.includes('..') || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('Export path is outside the private exports directory');
  return assertPrivateStatePath(resolved, true);
}
function safeErrorCode(error: unknown): string {
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : '';
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'ARCHIVE_EXPORT_FAILED';
}

/** Exports preserved originals only; normalized-only messages are visible in coverage, never fabricated as originals. */
export function exportOpenArchive(requestedAccounts: number | number[], format: OpenArchiveFormat, requestedDirectory?: string): {
  directory: string; manifestPath: string; manifest: OpenArchiveManifest;
} {
  const accountIds = [...new Set(Array.isArray(requestedAccounts) ? requestedAccounts : [requestedAccounts])].sort((a, b) => a - b);
  if (!accountIds.length || accountIds.length > 50 || accountIds.some(id => !Number.isSafeInteger(id) || id < 1)) throw new TypeError('Select between 1 and 50 valid source accounts');
  requireAccess('read', 'export'); for (const accountId of accountIds) requireAccount(accountId); requireExportPolicy(accountIds);
  if (!['eml', 'maildir', 'mbox'].includes(format)) throw new TypeError('Unsupported open archive format');
  const providers = new Map((getDatabase().prepare(`SELECT id, provider FROM accounts WHERE id IN (${accountIds.map(() => '?').join(',')})`)
    .all(...accountIds) as Array<{ id: number; provider: string }>).map(row => [row.id, row.provider]));
  if (providers.size !== accountIds.length) throw new Error('Source account is unavailable');
  const base = outputDirectory(requestedDirectory);
  preparePrivateDirectory(base);
  const directory = join(base, `intentmail-${accountIds.join('-')}-${Date.now()}-${randomUUID()}`);
  preparePrivateDirectory(directory);
  const manifest: OpenArchiveManifest = { schemaVersion: 1, format, createdAt: new Date().toISOString(), accountId: accountIds[0]!,
    ...(accountIds.length > 1 ? { accountIds } : {}),
    sources: [], errors: [], coverage: { normalizedEmails: 0, withoutPreservedSource: 0, exportedOriginals: 0 } };
  const mboxRecords: Buffer[] = []; let mboxSize = 0; let examined = 0; let exportBytes = 0;
  for (const accountId of accountIds) {
    let afterId = 0;
    while (true) {
      const page = listSourceArchives(accountId, { afterId, limit: 500 });
      manifest.coverage.normalizedEmails += page.coverage.normalizedEmails;
      manifest.coverage.withoutPreservedSource += page.coverage.withoutPreservedSource;
      for (const source of page.items) {
        if (++examined > MAX_SOURCES) throw new RangeError('Archive export exceeds the source limit');
        afterId = source.id;
        if (source.availability !== 'available') { manifest.errors.push({ sourceId: source.id, code: source.availability === 'corrupt' ? 'BLOB_CORRUPT' : 'BLOB_UNAVAILABLE' }); continue; }
        try {
          const bytes = readOriginal(accountId, source.id);
          if (bytes.length !== source.size) throw Object.assign(new Error('Original size mismatch'), { code: 'BLOB_CORRUPT' });
          if (exportBytes + bytes.length > MAX_EXPORT_BYTES) throw new RangeError('Archive export exceeds the byte limit');
          const item: OpenArchiveManifest['sources'][number] = { sourceId: source.id, sourceAccountId: accountId, provider: providers.get(accountId)!,
            folderId: source.folderId, epoch: source.epoch, remoteId: source.remoteId, sha256: source.sha256, size: source.size, provenance: source.provenance,
            parts: source.parts.map(p => ({ partId: p.partId, sha256: p.sha256, size: p.size, availability: p.availability })) };
          if (format === 'eml') {
            const name = `${accountId}-${source.id}-${source.sha256}.eml`; const file = join(directory, 'messages', name);
            preparePrivateDirectory(join(directory, 'messages')); writePrivateFile(file, bytes); item.file = `messages/${name}`;
          } else if (format === 'maildir') {
            const name = `${accountId}-${source.id}.${source.sha256}:2,`; const file = join(directory, 'Maildir', 'cur', name);
            preparePrivateDirectory(join(directory, 'Maildir', 'cur')); writePrivateFile(file, bytes); item.file = `Maildir/cur/${name}`;
          } else {
            const framed = encodeMboxrdMessage(bytes);
            if (mboxSize + framed.length > MAX_EXPORT_BYTES) throw new RangeError('Archive export exceeds the byte limit');
            item.file = 'archive.mbox'; item.offset = mboxSize; item.framedSize = framed.length;
            mboxRecords.push(framed); mboxSize += framed.length;
          }
          exportBytes += bytes.length;
          manifest.sources.push(item); manifest.coverage.exportedOriginals++;
        } catch (error) { manifest.errors.push({ sourceId: source.id, code: safeErrorCode(error) }); }
      }
      if (!page.nextAfterId) break;
    }
  }
  if (format === 'mbox' && mboxRecords.length) writePrivateFile(join(directory, 'archive.mbox'), Buffer.concat(mboxRecords, mboxSize));
  const manifestPath = join(directory, 'manifest.json');
  writePrivateFile(manifestPath, JSON.stringify(manifest, null, 2));
  assertPrivateStatePath(directory, true); assertPrivateStatePath(manifestPath);
  return { directory, manifestPath, manifest };
}

const MAX_IMPORT_FILE_BYTES = 512 * 1024 * 1024;
const MAX_IMPORT_ITEMS = 100_000;
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export interface OpenArchiveImportProgress { item: number; total: number; sourceId: number | null; outcome: 'imported' | 'skipped' | 'error' }

/** Import an exported archive one message at a time. Source identity makes replays idempotent. */
export async function importOpenArchive(accountId: number, requestedDirectory: string, options: {
  onItemComplete?: (progress: OpenArchiveImportProgress) => void;
} = {}): Promise<{
  imported: number; skipped: number; errors: Array<{ sourceId: number | null; code: string }>;
}> {
  requireAccess('read', 'sync'); requireAccount(accountId); requireIngestionPolicy(accountId);
  const directory = outputDirectory(requestedDirectory);
  assertPrivateStatePath(directory, true);
  const manifestPath = join(directory, 'manifest.json');
  const hasManifest = existsSync(manifestPath);
  if (hasManifest) assertPrivateStatePath(manifestPath);
  let manifest: OpenArchiveManifest;
  if (hasManifest) {
    if (statSync(manifestPath).size > 16 * 1024 * 1024) throw new RangeError('Archive manifest exceeds import limit');
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as OpenArchiveManifest;
  } else {
    const files: string[] = [];
    const walk = (path: string): void => {
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        const child = join(path, entry.name); assertPrivateStatePath(child, entry.isDirectory());
        if (entry.isDirectory()) walk(child); else if (entry.isFile()) files.push(child);
        if (files.length > MAX_IMPORT_ITEMS) throw new RangeError('Archive exceeds the item limit');
      }
    };
    walk(directory);
    files.sort();
    const mboxFile = files.find(file => /(?:^|\/)(?:archive\.mbox|mbox|.*\.mbox)$/i.test(file));
    if (mboxFile) {
      if (files.length !== 1) throw new TypeError('Mbox import directory must contain only one mbox file');
      const raw = readFileSync(mboxFile); if (raw.length > MAX_IMPORT_FILE_BYTES) throw new RangeError('Archive exceeds import byte limit');
      const records = decodeMboxrd(raw);
      manifest = { schemaVersion: 1, format: 'mbox', createdAt: '', accountId, errors: [], coverage: { normalizedEmails: records.length, withoutPreservedSource: records.length, exportedOriginals: records.length },
        sources: records.map((bytes, index) => ({ sourceId: index + 1, folderId: `external-mbox:${relative(directory, mboxFile)}`, epoch: 'external-v1', remoteId: String(index + 1),
          sha256: digest(bytes), size: bytes.length, provenance: 'external-mbox', parts: [] })) };
    } else {
      const messages = files.filter(file => /\.eml$/i.test(file) || /\/(?:cur|new)\//.test(file));
      manifest = { schemaVersion: 1, format: 'eml', createdAt: '', accountId, errors: [], coverage: { normalizedEmails: messages.length, withoutPreservedSource: messages.length, exportedOriginals: messages.length },
        sources: messages.map((file, index) => { const bytes = readFileSync(file); if (bytes.length > MAX_IMPORT_FILE_BYTES) throw new RangeError('Archive item exceeds import byte limit');
          return { sourceId: index + 1, folderId: `external:${relative(directory, file)}`, epoch: 'external-v1', remoteId: relative(directory, file),
            sha256: digest(bytes), size: bytes.length, provenance: 'external-eml', file: relative(directory, file), parts: [] }; }) };
    }
  }
  if (manifest.schemaVersion !== 1 || !['eml', 'maildir', 'mbox'].includes(manifest.format) ||
      !Array.isArray(manifest.sources) || manifest.sources.length > MAX_IMPORT_ITEMS) throw new TypeError('Invalid archive manifest');
  const manifestAccounts = manifest.accountIds ?? [manifest.accountId];
  if (!Number.isSafeInteger(manifest.accountId) || manifest.accountId < 1 || !Array.isArray(manifestAccounts) || manifestAccounts.length < 1 ||
      manifestAccounts.length > 50 || manifestAccounts.some(id => !Number.isSafeInteger(id) || id < 1) || new Set(manifestAccounts).size !== manifestAccounts.length) {
    throw new TypeError('Invalid archive account provenance');
  }
  let mbox: Buffer[] = [];
  if (manifest.format === 'mbox') {
    const path = join(directory, 'archive.mbox'); assertPrivateStatePath(path);
    const bytes = readFileSync(path); if (bytes.length > MAX_IMPORT_FILE_BYTES) throw new RangeError('Archive exceeds import byte limit');
    mbox = decodeMboxrd(bytes);
  }
  const result = { imported: 0, skipped: 0, errors: [] as Array<{ sourceId: number | null; code: string }> };
  for (let index = 0; index < manifest.sources.length; index++) {
    const source = manifest.sources[index];
    let outcome: OpenArchiveImportProgress['outcome'] = 'error';
    try {
      if (!Number.isSafeInteger(source.sourceId) || !/^[a-f0-9]{64}$/.test(source.sha256) || !Number.isSafeInteger(source.size) || source.size < 0 || source.size > MAX_IMPORT_FILE_BYTES) throw new TypeError('Invalid source manifest entry');
      let bytes: Buffer;
      if (manifest.format === 'mbox') {
        const decoded = mbox[index]; if (!decoded || !Number.isSafeInteger(source.size) || decoded.length < source.size) throw new TypeError('Mbox item is missing or truncated');
        bytes = decoded.subarray(0, source.size);
      } else {
        if (typeof source.file !== 'string' || source.file.includes('..') || isAbsolute(source.file)) throw new TypeError('Invalid archive item path');
        const path = join(directory, source.file); assertPrivateStatePath(path);
        if (statSync(path).size > MAX_IMPORT_FILE_BYTES) throw new RangeError('Archive item exceeds import byte limit');
        bytes = readFileSync(path);
      }
      if (bytes.length !== source.size || digest(bytes) !== source.sha256) throw new TypeError('Original hash or size mismatch');
      if (typeof source.folderId !== 'string' || typeof source.epoch !== 'string' || typeof source.remoteId !== 'string') throw new TypeError('Invalid source identity');
      if (source.sourceAccountId !== undefined && (!Number.isSafeInteger(source.sourceAccountId) || source.sourceAccountId < 1 || !manifestAccounts.includes(source.sourceAccountId))) {
        throw new TypeError('Invalid source account provenance');
      }
      const sourceAccountId = source.sourceAccountId ?? manifest.accountId;
      if (source.provider !== undefined && !['gmail', 'outlook', 'imap'].includes(source.provider)) throw new TypeError('Invalid source provider');
      const sourceProvider = source.provider ?? 'external';
      // Keep legacy single-account manifests on their original stable identity tuple.
      const identityMaterial = JSON.stringify([sourceAccountId, source.folderId, source.epoch, source.remoteId, source.sha256]);
      const identityHash = digest(Buffer.from(identityMaterial));
      const providerMessageId = `open-format:${identityHash}`;
      const existing = getEmailByProviderMessageId(accountId, providerMessageId);
      if (existing && getDatabase().prepare(`SELECT 1 FROM archive_sources WHERE account_id=? AND email_id=? AND sha256=? AND parse_status='parsed'`)
        .get(accountId, existing.id, source.sha256)) { result.skipped++; outcome = 'skipped'; }
      else {
        const parsed = await simpleParser(bytes, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true, skipTextLinks: true });
        const from = parsed.from && !Array.isArray(parsed.from) ? parsed.from.value : [];
        const to = parsed.to ? (Array.isArray(parsed.to) ? parsed.to : [parsed.to]).flatMap(a => a.value) : [];
        const cc = parsed.cc ? (Array.isArray(parsed.cc) ? parsed.cc : [parsed.cc]).flatMap(a => a.value) : [];
        const bcc = parsed.bcc ? (Array.isArray(parsed.bcc) ? parsed.bcc : [parsed.bcc]).flatMap(a => a.value) : [];
        const date = parsed.date;
        if (!from.length || !date || !Number.isFinite(date.getTime())) throw new TypeError('Message is missing required sender/date metadata');
        await runAccountSync(accountId, async () => {
          const remoteId = identityHash; const folderId = `open-format:${sourceProvider}:${sourceAccountId}:${source.folderId}`.slice(0, 2048);
          const archiveId = await captureOriginal({ accountId, folderId, epoch: 'open-format-v1', remoteId }, [bytes], { expectedSize: bytes.length, provenance: 'reconstructed' });
          const email = upsertEmail({ accountId, providerMessageId, from: { address: from[0].address ?? '', name: from[0].name ?? undefined },
            to: to.filter(a => a.address).map(a => ({ address: a.address!, name: a.name ?? undefined })),
            cc: cc.filter(a => a.address).map(a => ({ address: a.address!, name: a.name ?? undefined })),
            bcc: bcc.filter(a => a.address).map(a => ({ address: a.address!, name: a.name ?? undefined })),
            subject: parsed.subject ?? '', bodyText: parsed.text, bodyHtml: typeof parsed.html === 'string' ? parsed.html : undefined,
            snippet: parsed.text?.slice(0, 200), date: date.toISOString(), receivedAt: date.toISOString(),
            flags: [], labels: [folderId], inReplyTo: parsed.inReplyTo, references: Array.isArray(parsed.references) ? parsed.references.join(' ') : parsed.references,
            rawHeaders: Object.fromEntries(parsed.headerLines.map(h => [h.key, h.line])), sizeBytes: bytes.length, hasAttachments: parsed.attachments.length > 0 });
          for (let part = 0; part < parsed.attachments.length; part++) await captureArchivePart(accountId, archiveId, `${providerMessageId}:attachment:${part + 1}`,
            [parsed.attachments[part].content], { expectedSize: parsed.attachments[part].size, maxBytes: MAX_ARCHIVE_BYTES });
          const db = getDatabase(); db.transaction(() => {
            commitSourceArchive(accountId, archiveId, email.id);
            if (parsed.attachments.length) upsertAttachmentsForEmail(email.id, parsed.attachments.map((a, part) => ({ filename: a.filename ?? `attachment-${part + 1}`,
              mimeType: a.contentType, sizeBytes: a.size, contentId: a.contentId, providerAttachmentId: `${providerMessageId}:attachment:${part + 1}` })));
          }).immediate();
        });
        result.imported++; outcome = 'imported';
      }
    } catch (error) { result.errors.push({ sourceId: Number.isSafeInteger(source?.sourceId) ? source.sourceId : null,
      code: error instanceof Error && 'code' in error && typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : 'ARCHIVE_IMPORT_ITEM_FAILED' }); }
    options.onItemComplete?.({ item: index + 1, total: manifest.sources.length,
      sourceId: Number.isSafeInteger(source?.sourceId) ? source.sourceId : null, outcome });
  }
  return result;
}

