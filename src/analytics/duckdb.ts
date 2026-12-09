import { createAnalyticsTables } from './schema.js';
export { createAnalyticsTables } from './schema.js';
/** DuckDB analytics connection, using the prebuilt Neo binding for the existing 1.4.4 file format. */
import { DuckDBInstance, type DuckDBConnection, type DuckDBValue, type DuckDBPreparedStatement, DuckDBTypeId, blobValue, listValue, timestampValue } from '@duckdb/node-api';
import * as path from 'node:path';
import { INDEXES_DIR } from '../config.js';
import { assertAnalyticsSession } from './archive-session.js';
import { assertPrivateStatePath, preparePrivateDirectory, usePrivateCreationMask } from '../storage/private-state.js';

const DEFAULT_DB_PATH = path.join(INDEXES_DIR, 'analytics.duckdb');
let instance: DuckDBInstance | undefined;
let connectionPromise: Promise<DuckDBConnection> | undefined;
let activePath: string | undefined;
let operations: Promise<unknown> = Promise.resolve();

// Keep each transaction and shutdown contiguous with respect to all manager operations.
function serialize<T>(operation: () => Promise<T>): Promise<T> {
  assertAnalyticsSession();
  const result = operations.then(() => { assertAnalyticsSession(); return operation(); });
  operations = result.catch(() => undefined);
  return result;
}

export function initDuckDB(dbPath: string = DEFAULT_DB_PATH): Promise<DuckDBConnection> {
  assertAnalyticsSession();
  if (connectionPromise) {
    if (path.resolve(dbPath) !== activePath) return Promise.reject(new Error('DuckDB is already open at another path'));
    return connectionPromise;
  }
  try {
    dbPath = assertPrivateStatePath(dbPath);
    assertPrivateStatePath(`${dbPath}.wal`);
    preparePrivateDirectory(path.dirname(dbPath));
    const tempDir = preparePrivateDirectory(`${dbPath}.tmp`);
    usePrivateCreationMask();
    activePath = path.resolve(dbPath);
    connectionPromise = (async () => {
      let conn: DuckDBConnection | undefined;
      try {
        instance = await DuckDBInstance.create(dbPath);
        conn = await instance.connect();
        await conn.run(`SET temp_directory = '${tempDir.replaceAll("'", "''")}'`);
        await createAnalyticsTables(conn);
        return conn;
      } catch (error) {
        conn?.closeSync(); instance?.closeSync();
        instance = undefined; activePath = undefined; connectionPromise = undefined;
        throw error;
      }
    })();
    return connectionPromise;
  } catch (error) {
    return Promise.reject(error);
  }
}

export function getDuckDB(): Promise<DuckDBConnection> {
  assertAnalyticsSession();
  return connectionPromise ?? initDuckDB();
}

export function closeDuckDB(): Promise<void> {
  return serialize(async () => {
    const pending = connectionPromise;
    try { if (pending) (await pending).closeSync(); }
    finally {
      instance?.closeSync(); instance = undefined;
      connectionPromise = undefined; activePath = undefined;
    }
  });
}

/** Bind supported application values explicitly; never stringify unknown objects. */
function bindValue(value: unknown): DuckDBValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'bigint' || typeof value === 'number') return value;
  if (value instanceof Date) return timestampValue(BigInt(value.getTime()) * 1000n);
  if (value instanceof Uint8Array) return blobValue(value);
  if (Array.isArray(value)) return listValue(value.map(bindValue));
  throw new TypeError('Unsupported DuckDB parameter type');
}

async function withBoundStatement<T>(conn: DuckDBConnection, sql: string, params: unknown[], operation: (stmt: DuckDBPreparedStatement) => Promise<T>): Promise<T> {
  const stmt = await conn.prepare(sql);
  try {
    if (stmt.parameterCount !== params.length) throw new Error('DuckDB parameter count mismatch');
    for (let i = 0; i < params.length; i++) {
      // An empty list has no inferable element type. Preserve the SQL target's list type.
      const type = Array.isArray(params[i]) && stmt.parameterTypeId(i + 1) === DuckDBTypeId.LIST
        ? stmt.parameterType(i + 1) : undefined;
      stmt.bindValue(i + 1, bindValue(params[i]), type);
    }
    return await operation(stmt);
  } finally { stmt.destroySync(); }
}

async function execute(conn: DuckDBConnection, sql: string, params: unknown[]): Promise<void> {
  if (params.length) await withBoundStatement(conn, sql, params, async stmt => { await stmt.run(); });
  else await conn.run(sql);
}

export function queryDuckDB<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  return serialize(async () => {
    const conn = await getDuckDB();
    if (params.length) return withBoundStatement(conn, sql, params, async stmt => (await stmt.runAndReadAll()).getRowObjectsJS() as T[]);
    return (await conn.runAndReadAll(sql)).getRowObjectsJS() as T[];
  });
}

export function runDuckDB(sql: string, params: unknown[] = []): Promise<void> {
  return serialize(async () => {
    const conn = await getDuckDB();
    await execute(conn, sql, params);
  });
}

export function runDuckDBTransaction(statements: Array<{ sql: string; params?: unknown[] }>): Promise<void> {
  return serialize(async () => {
    const conn = await getDuckDB();
    await conn.run('BEGIN TRANSACTION');
    try {
      for (const stmt of statements) {
        await execute(conn, stmt.sql, stmt.params ?? []);
      }
      await conn.run('COMMIT');
    } catch (error) {
      await conn.run('ROLLBACK');
      throw error;
    }
  });
}

export async function getDuckDBVersion(): Promise<string> {
  const rows = await queryDuckDB<{ version: string }>('SELECT version() as version');
  return rows[0]?.version || 'unknown';
}

export type { DuckDBInstance as DuckDatabase, DuckDBConnection as DuckConnection } from '@duckdb/node-api';
