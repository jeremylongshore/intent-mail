import { createHash } from 'node:crypto';
import { fork, type ChildProcess } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireAccess, requireAccount } from '../../security/access.js';
import { requireAttachmentTextPolicy } from '../../security/content-policy.js';
import { guardAccount, guardStorageCapability } from '../../security/storage-scope.js';
import { getDatabase } from '../database.js';
import { readPreservedAttachment } from './source-archive.js';

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_TEXT_CHARACTERS = 1_000_000;
const MAX_PDF_PAGES = 250;
const MAX_TIMEOUT_MS = 15_000;
const EXTRACTOR_VERSION = 'intentmail-attachment-text-v1+pdfjs-6.5.438';
type WorkerStatus = 'indexed' | 'unsupported' | 'encrypted' | 'failed' | 'timeout';
interface WorkerReply { status: WorkerStatus; text?: string; diagnostic?: string }
interface AttachmentRow { id: number; email_id: number; account_id: number; filename: string; mime_type: string; size_bytes: number; provider_attachment_id: string | null }
export interface IndexAttachmentTextOptions { limit?: number; rebuild?: boolean; timeoutMs?: number }

function workerPath(): { file: string; execArgv: string[] } {
  const typescript = import.meta.url.endsWith('.ts');
  return { file: join(dirname(fileURLToPath(import.meta.url)), `attachment-text-worker.${typescript ? 'ts' : 'js'}`),
    execArgv: typescript ? ['--import', 'tsx', '--max-old-space-size=256'] : ['--max-old-space-size=256'] };
}

function runWorker(row: AttachmentRow, bytes: Buffer, timeoutMs: number): Promise<WorkerReply> {
  const worker = workerPath();
  return new Promise((resolve) => {
    let settled = false;
    const child: ChildProcess = fork(worker.file, [], { execArgv: worker.execArgv,
      env: { PATH: process.env.PATH ?? '', NODE_ENV: process.env.NODE_ENV ?? 'production' },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced' });
    const finish = (reply: WorkerReply) => {
      if (settled) return; settled = true; clearTimeout(timer); resolve(reply);
      if (!child.killed) child.kill('SIGKILL');
    };
    const timer = setTimeout(() => finish({ status: 'timeout' }), timeoutMs);
    child.once('message', (message: WorkerReply) => {
      if (!message || !['indexed', 'unsupported', 'encrypted', 'failed', 'timeout'].includes(message.status) ||
          typeof message.text === 'string' && Buffer.byteLength(message.text) > MAX_TEXT_CHARACTERS * 4) return finish({ status: 'failed' });
      finish(message);
    });
    child.once('error', () => finish({ status: 'failed' }));
    child.once('exit', () => finish({ status: 'failed' }));
    try { child.send({ mimeType: row.mime_type.toLowerCase().split(';')[0].trim(), bytes,
      maxPages: MAX_PDF_PAGES, maxCharacters: MAX_TEXT_CHARACTERS }); }
    catch { finish({ status: 'failed' }); }
  });
}

function persist(accountId: number, row: AttachmentRow, sourceHash: string | null, status: string, text: string | null): boolean {
  const db = getDatabase();
  return db.prepare(`UPDATE attachments SET text_extraction_status=?,extracted_text=?,text_source_sha256=?,
      text_extractor_version=?,text_extracted_at=datetime('now')
    WHERE id=? AND email_id=? AND size_bytes=? AND provider_attachment_id IS ?
      AND EXISTS (SELECT 1 FROM emails e WHERE e.id=attachments.email_id AND e.account_id=?)`)
    .run(status, text, sourceHash, EXTRACTOR_VERSION, row.id, row.email_id, row.size_bytes, row.provider_attachment_id, accountId).changes === 1;
}

/** Opt-in local indexing. Each parser runs in a memory-bounded, deadline-killed child process. */
export async function indexAttachmentText(accountId: number, options: IndexAttachmentTextOptions = {}) {
  requireAccess('read', 'sync'); requireAccount(accountId); guardAccount(accountId); guardStorageCapability('sync');
  requireAttachmentTextPolicy(accountId);
  const limit = options.limit ?? 20; const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) throw new RangeError('Invalid attachment text work limits');
  const db = getDatabase();
  if (options.rebuild) db.transaction(() => {
    db.prepare(`UPDATE attachments SET text_extraction_status='not_requested',extracted_text=NULL,text_source_sha256=NULL,
      text_extractor_version=NULL,text_extracted_at=NULL WHERE email_id IN (SELECT id FROM emails WHERE account_id=?)`).run(accountId);
  }).immediate();
  const rows = db.prepare(`SELECT a.id,a.email_id,e.account_id,a.filename,a.mime_type,a.size_bytes,a.provider_attachment_id
    FROM attachments a JOIN emails e ON e.id=a.email_id WHERE e.account_id=? AND a.text_extraction_status='not_requested'
    ORDER BY a.id LIMIT ?`).all(accountId, limit) as AttachmentRow[];
  const result = { processed: 0, indexed: 0, unsupported: 0, errors: [] as Array<{ attachmentId: number; code: string }> };
  for (const row of rows) {
    let status: string; let errorCode: string | undefined; let text: string | null = null; let sourceHash: string | null = null;
    try {
      const supported = ['text/plain', 'text/csv', 'application/pdf'].includes(row.mime_type.toLowerCase().split(';')[0].trim());
      if (!supported) { status = 'unsupported'; result.unsupported++; }
      else if (row.size_bytes > MAX_ATTACHMENT_BYTES) { status = 'too_large'; errorCode = 'ATTACHMENT_TOO_LARGE'; }
      else {
        const bytes = row.provider_attachment_id ? readPreservedAttachment(row.email_id, row.provider_attachment_id) : null;
        if (!bytes) { status = 'failed'; errorCode = 'SOURCE_UNAVAILABLE'; }
        else {
          sourceHash = createHash('sha256').update(bytes).digest('hex');
          if (bytes.length > MAX_ATTACHMENT_BYTES) { status = 'too_large'; errorCode = 'ATTACHMENT_TOO_LARGE'; }
          else {
            const worker = await runWorker(row, bytes, timeoutMs);
            if (worker.status === 'indexed' && typeof worker.text === 'string' && worker.text) { status = 'indexed'; text = worker.text; result.indexed++; }
            else if (worker.status === 'unsupported') { status = 'unsupported'; result.unsupported++; }
            else if (worker.status === 'encrypted') { status = 'encrypted'; errorCode = 'PDF_ENCRYPTED'; }
            else if (worker.status === 'timeout') { status = 'timeout'; errorCode = 'PARSER_TIMEOUT'; }
            else { status = 'failed'; errorCode = worker.diagnostic && /^[A-Z0-9_]{1,64}$/.test(worker.diagnostic) ? worker.diagnostic : 'PARSER_FAILED'; }
          }
        }
      }
      if (!persist(accountId, row, sourceHash, status, text)) { errorCode = 'ATTACHMENT_CHANGED'; }
      else result.processed++;
    } catch {
      status = 'failed'; errorCode = 'SOURCE_UNAVAILABLE';
      persist(accountId, row, sourceHash, status, null);
    }
    if (errorCode) result.errors.push({ attachmentId: row.id, code: errorCode });
  }
  return result;
}
