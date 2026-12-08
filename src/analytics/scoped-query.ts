/** Arbitrary analytics SQL runs only against an isolated, account-only snapshot. */
import { DuckDBInstance, StatementType, listValue, timestampValue, type DuckDBAppender, type DuckDBConnection, type DuckDBValue } from '@duckdb/node-api';
import { getDatabase } from '../storage/database.js';
import { requireAccess, requireAccount } from '../security/access.js';
import { createAnalyticsTables } from './duckdb.js';
import type { EmailRow } from '../types/email.js';

const SNAPSHOT_LIMIT = 64 * 1024 * 1024;
const RESULT_LIMIT = 2 * 1024 * 1024;
const DEADLINE_MS = 5_000;
let activeQueries = 0;
function timestamp(value: string | null): DuckDBValue {
  if (value === null) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new Error('Invalid date in analytics snapshot');
  return timestampValue(BigInt(time) * 1000n);
}
function append(appender: DuckDBAppender, values: DuckDBValue[]): void {
  for (let i = 0; i < values.length; i++) appender.appendValue(values[i], appender.columnType(i));
  appender.endRow();
}
async function snapshot(conn: DuckDBConnection, accountId: number, deadline: number): Promise<void> {
  const emails = await conn.createAppender('emails_analytics');
  let attachments: DuckDBAppender | undefined;
  try {
    attachments = await conn.createAppender('attachments_analytics');
    let bytes = 0;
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
        const flags = new Set((row.flags || '').split(','));
        append(emails, [row.id, row.account_id, row.provider_message_id, row.thread_id,
          row.from_address, row.from_name, row.from_address.split('@').pop()?.toLowerCase() ?? '',
          row.subject, row.snippet, timestamp(row.date), timestamp(row.received_at),
          flags.has('SEEN'), flags.has('FLAGGED'), flags.has('DRAFT'), flags.has('ANSWERED'),
          row.size_bytes, row.has_attachments === 1, listValue(labels), timestamp(new Date().toISOString())]);
      }
      emails.flushSync();
      const rows2 = db.prepare(`SELECT a.id, a.email_id, e.account_id, a.filename, a.mime_type,
        a.size_bytes, a.content_hash, a.extracted_at FROM attachments a JOIN emails e ON e.id = a.email_id
        WHERE e.account_id = ?`).iterate(accountId);
      for (const value of rows2) {
        const row = value as { id: number; email_id: number; account_id: number; filename: string; mime_type: string; size_bytes: number; content_hash: string | null; extracted_at: string | null };
        budget(row);
        append(attachments!, [row.id, row.email_id, row.account_id, row.filename, row.mime_type,
          row.size_bytes, row.content_hash, timestamp(row.extracted_at)]);
      }
    })();
  } finally { try { attachments?.closeSync(); } finally { emails.closeSync(); } }
}

export async function queryAccountAnalytics(sql: string, limit = 100): Promise<Record<string, unknown>[]> {
  requireAccess('read');
  const accountId = requireAccount();
  if (typeof sql !== 'string' || !sql.trim() || Buffer.byteLength(sql) > 20_000 || !Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('Invalid analytics query');
  if (activeQueries >= 2) throw new Error('Analytics capacity reached; retry later');
  activeQueries++;
  let instance: DuckDBInstance | undefined;
  let conn: DuckDBConnection | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    instance = await DuckDBInstance.create(':memory:', {
      // Configure scratch space before disabling all filesystem access. The
      // engine rejects later temp_directory changes once external access is off.
      temp_directory: '',
      enable_external_access: 'false', autoinstall_known_extensions: 'false',
      autoload_known_extensions: 'false', allow_unsigned_extensions: 'false',
      memory_limit: '128MB', threads: '1',
    });
    conn = await instance.connect();
    await conn.run('SET max_expression_depth = 100');
    await conn.run('SET lock_configuration = true');
    await createAnalyticsTables(conn);
    await snapshot(conn, accountId, Date.now() + DEADLINE_MS);
    requireAccount(accountId);
    let timedOut = false;
    timer = setTimeout(() => { timedOut = true; conn?.interrupt(); }, DEADLINE_MS);
    const statements = await conn.extractStatements(sql);
    if (statements.count !== 1) throw new Error('One SELECT statement is required');
    const statement = await statements.prepare(0);
    try {
      if (statement.statementType !== StatementType.SELECT || statement.parameterCount !== 0) throw new Error('One SELECT statement without parameters is required');
    } finally { statement.destroySync(); }
    // The engine parser above validates the single statement. The outer limit
    // bounds results, not authorization; isolation and engine settings do that.
    const result = await conn.runAndReadAll(`SELECT * FROM (${sql.trim().replace(/;\s*$/, '')}) AS scoped_query LIMIT ${limit}`);
    if (timedOut) throw new Error('Analytics query timed out');
    requireAccess('read'); requireAccount(accountId);
    const json = JSON.stringify(result.getRowObjectsJS(), (_key, value) => typeof value === 'bigint' ? value.toString() : value);
    if (Buffer.byteLength(json) > RESULT_LIMIT) throw new Error('Analytics result budget exceeded');
    return JSON.parse(json) as Record<string, unknown>[];
  } finally {
    if (timer) clearTimeout(timer);
    try { conn?.closeSync(); } finally { instance?.closeSync(); activeQueries--; }
  }
}
