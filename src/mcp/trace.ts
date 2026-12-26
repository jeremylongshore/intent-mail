/** Optional local call trace for speed and relevance work. It records numbers and local IDs, never mail or query text. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, renameSync, writeSync } from 'node:fs';
import { preparePrivateFile } from '../storage/private-state.js';

export const TRACE_MAX_BYTES = 10 * 1024 * 1024;
const MAX_IDS = 50;
type Stages = Record<string, number>;
const active = new AsyncLocalStorage<Stages>();

/** Adds elapsed time to the traced call. Without a trace it only runs the work. */
export async function traceStage<T>(name: 'index' | 'embed' | 'rank', work: () => T | Promise<T>): Promise<T> {
  const stages = active.getStore();
  if (!stages) return await work();
  const started = performance.now();
  try { return await work(); }
  finally { stages[name] = Math.round(((stages[name] ?? 0) + performance.now() - started) * 10) / 10; }
}

const id = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
/** Reads only result counts and integer IDs from the two search response shapes. */
function searchResult(result: unknown): { results?: number; total?: number; closest?: number; ids?: number[] } {
  try {
    const text = (result as { content?: Array<{ text?: unknown }> }).content?.[0]?.text;
    if (typeof text !== 'string') return {};
    const body = JSON.parse(text) as { emails?: unknown; results?: unknown; total?: unknown; totalMatches?: unknown; closestMatches?: unknown };
    const rows = Array.isArray(body.emails) ? body.emails : Array.isArray(body.results) ? body.results : undefined;
    if (!rows) return {};
    const total = body.total ?? body.totalMatches;
    const closest = Array.isArray(body.closestMatches) ? body.closestMatches : undefined;
    return { results: rows.length, closest: closest?.length, total: Number.isSafeInteger(total) ? total as number : undefined,
      ids: (rows.length ? rows : closest ?? []).map(row => (row as { id?: unknown } | null)?.id).filter(id).slice(0, MAX_IDS) };
  } catch { return {}; }
}
function opened(args: unknown): number | undefined {
  const value = (args as { emailId?: unknown } | undefined)?.emailId;
  return id(value) ? value : undefined;
}
function errorCode(error: unknown): string {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'OPERATION_FAILED';
}
function append(path: string, line: string): void {
  const file = preparePrivateFile(path);
  let fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
  try {
    if (fstatSync(fd).size + Buffer.byteLength(line) > TRACE_MAX_BYTES) {
      closeSync(fd); fd = -1;
      renameSync(file, `${file}.1`); // One earlier file is kept; older traces are replaced.
      preparePrivateFile(path);
      fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
    }
    writeSync(fd, line);
  } finally { if (fd >= 0) closeSync(fd); }
}

export type CallTracer = <T>(tool: string, args: unknown, client: string | undefined, work: () => Promise<T>) => Promise<T>;
/** Tracing stays off without a path, and a trace failure never changes the tool result. */
export function createCallTracer(path = process.env.INTENTMAIL_TRACE_FILE): CallTracer {
  if (!path) return (_tool, _args, _client, work) => work();
  const session = randomBytes(8).toString('hex');
  let call = 0; let warned = false;
  return async (tool, args, client, work) => {
    const stages: Stages = {}; const started = performance.now(); const sequence = ++call;
    const at = new Date().toISOString();
    const write = (outcome: object) => {
      try {
        append(path, JSON.stringify({ v: 1, at, session, call: sequence,
          client: (client ?? 'unknown').replace(/[^\w .:/-]/g, '').slice(0, 64), tool,
          ms: Math.round((performance.now() - started) * 10) / 10, stages, openedId: opened(args), ...outcome }) + '\n');
      } catch {
        if (!warned) console.error('Call trace unavailable; check INTENTMAIL_TRACE_FILE permissions');
        warned = true;
      }
    };
    let result;
    try { result = await active.run(stages, work); }
    catch (error) { write({ ok: false, error: errorCode(error) }); throw error; }
    write({ ok: !(result as { isError?: boolean } | undefined)?.isError,
      bytes: Buffer.byteLength(JSON.stringify(result) ?? ''), ...searchResult(result) });
    return result;
  };
}
