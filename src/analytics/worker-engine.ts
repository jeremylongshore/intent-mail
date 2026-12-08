/** Runs ONLY in the OS sandbox. Stdin contains selected-account metadata, never credentials. */
import { DuckDBInstance, StatementType, listValue, timestampValue, type DuckDBAppender, type DuckDBValue } from '@duckdb/node-api';
import { createAnalyticsTables } from './schema.js';

function timestamp(value: string | null): DuckDBValue {
  if (value === null) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new Error('INPUT');
  return timestampValue(BigInt(time) * 1000n);
}
function append(appender: DuckDBAppender, values: DuckDBValue[]): void {
  for (let i = 0; i < values.length; i++) appender.appendValue(values[i], appender.columnType(i));
  appender.endRow();
}
export async function executeAnalytics(input: string): Promise<string> {
  const { sql, limit, emails, attachments } = JSON.parse(input);
  const instance = await DuckDBInstance.create(':memory:', {
    temp_directory: '', enable_external_access: 'false', autoinstall_known_extensions: 'false',
    autoload_known_extensions: 'false', allow_unsigned_extensions: 'false', allow_persistent_secrets: 'false',
    memory_limit: '128MB', threads: '1',
  });
  const conn = await instance.connect();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await conn.run('SET max_expression_depth = 100');
    await conn.run('SET lock_configuration = true');
    await createAnalyticsTables(conn);
    const appender = await conn.createAppender('emails_analytics');
    try {
      for (const row of emails) {
        const flags = new Set((row.flags || '').split(','));
        const labels: unknown = JSON.parse(row.labels || '[]');
        if (!Array.isArray(labels) || !labels.every(l => typeof l === 'string')) throw new Error('INPUT');
        append(appender, [row.id, row.account_id, row.provider_message_id, row.thread_id,
          row.from_address, row.from_name, row.from_address.split('@').pop()?.toLowerCase() ?? '',
          row.subject, row.snippet, timestamp(row.date), timestamp(row.received_at),
          flags.has('SEEN'), flags.has('FLAGGED'), flags.has('DRAFT'), flags.has('ANSWERED'),
          row.size_bytes, row.has_attachments === 1, listValue(labels), timestamp(new Date().toISOString())]);
      }
    } finally { appender.closeSync(); }
    const appender2 = await conn.createAppender('attachments_analytics');
    try {
      for (const row of attachments) append(appender2, [row.id, row.email_id, row.account_id, row.filename,
        row.mime_type, row.size_bytes, row.content_hash, timestamp(row.extracted_at)]);
    } finally { appender2.closeSync(); }
    timer = setTimeout(() => conn.interrupt(), 5000);
    const statements = await conn.extractStatements(sql);
    if (statements.count !== 1) throw new Error('QUERY');
    const statement = await statements.prepare(0);
    try {
      if (statement.statementType !== StatementType.SELECT || statement.parameterCount !== 0) throw new Error('QUERY');
    } finally { statement.destroySync(); }
    const result = await conn.runAndReadAll(`SELECT * FROM (${sql.trim().replace(/;\s*$/, '')}) AS scoped_query LIMIT ${limit}`);
    const output = JSON.stringify(result.getRowObjectsJS(), (_key, value) => typeof value === 'bigint' ? value.toString() : value);
    if (Buffer.byteLength(output) > 2 * 1024 * 1024) throw new Error('OUTPUT');
    return output;
  } finally { if (timer) clearTimeout(timer); conn.closeSync(); instance.closeSync(); }
}