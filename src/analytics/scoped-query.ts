/** Untrusted SQL sees only selected-account metadata inside a separate OS sandbox. */
import { getDatabase } from '../storage/database.js';
import { requireAccess, requireAccount } from '../security/access.js';
import type { EmailRow } from '../types/email.js';
import { runAnalyticsSandbox } from './sandbox.js';

const SNAPSHOT_LIMIT = 64 * 1024 * 1024;
let activeQueries = 0;
function snapshot(accountId: number) {
    const emails: EmailRow[] = []; const attachments: unknown[] = [];
    let bytes = 0; const deadline = Date.now() + 5000;
    function budget(row: unknown): void {
      requireAccount(accountId);
      bytes += Buffer.byteLength(JSON.stringify(row));
      if (bytes > SNAPSHOT_LIMIT || Date.now() > deadline) throw new Error('Analytics snapshot budget exceeded');
    }
    const db = getDatabase();
    db.transaction(() => {
      // Deliberately exclude message bodies, raw headers and credential tables.
      const rows = db.prepare(`SELECT id, account_id, provider_message_id, thread_id,
        from_address, from_name, subject, snippet, date, received_at, flags, size_bytes,
        has_attachments, labels FROM emails WHERE account_id = ?`).iterate(accountId);
      for (const value of rows) {
        const row = value as EmailRow; budget(row);
        const labels: unknown = JSON.parse(row.labels || '[]');
        if (!Array.isArray(labels) || !labels.every(l => typeof l === 'string')) throw new Error('Invalid analytics labels');
        emails.push(row);
      }
      const rows2 = db.prepare(`SELECT a.id, a.email_id, e.account_id, a.filename, a.mime_type,
        a.size_bytes, a.content_hash, a.extracted_at FROM attachments a JOIN emails e ON e.id = a.email_id
        WHERE e.account_id = ?`).iterate(accountId);
      for (const value of rows2) {
        const row = value as { id: number; email_id: number; account_id: number; filename: string; mime_type: string; size_bytes: number; content_hash: string | null; extracted_at: string | null };
        budget(row);
        attachments.push(row);
      }
    })();
    return { emails, attachments };
}

export async function queryAccountAnalytics(sql: string, limit = 100): Promise<Record<string, unknown>[]> {
  requireAccess('read');
  const accountId = requireAccount();
  if (typeof sql !== 'string' || !sql.trim() || Buffer.byteLength(sql) > 20_000 || !Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('Invalid analytics query');
  if (activeQueries >= 2) throw new Error('Analytics capacity reached; retry later');
  activeQueries++;
  try {
    const data = snapshot(accountId);
    requireAccess('read'); requireAccount(accountId);
    const json = await runAnalyticsSandbox(JSON.stringify({ ...data, sql, limit }));
    requireAccess('read'); requireAccount(accountId);
    const rows: unknown = JSON.parse(json);
    if (!Array.isArray(rows) || rows.length > limit || !rows.every(row => row !== null && typeof row === 'object' && !Array.isArray(row))) throw new Error('Invalid analytics response');
    return rows;
  } finally { activeQueries--; }
}
