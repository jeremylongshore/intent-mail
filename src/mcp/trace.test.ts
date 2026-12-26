import { afterEach, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCallTracer, traceStage, TRACE_MAX_BYTES } from './trace.js';

const roots: string[] = [];
const root = () => { const path = mkdtempSync(join(tmpdir(), 'intentmail-trace-')); roots.push(path); return path; };
const read = (path: string) => readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
afterEach(() => { vi.restoreAllMocks(); for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true }); });

it('stays off without a path and runs stages untouched', async () => {
  const work = vi.fn(async () => traceStage('embed', () => 7));
  expect(await createCallTracer('')('mail_search', {}, 'x', work)).toBe(7);
  expect(work).toHaveBeenCalledOnce();
});
it('records stage times per call and never the error message', async () => {
  const path = join(root(), 'calls.jsonl'); const trace = createCallTracer(path);
  await Promise.all([
    trace('mail_semantic_search', {}, 'a', () => traceStage('embed', () => new Promise(done => setTimeout(done, 20)))),
    trace('mail_search', {}, 'b', () => traceStage('rank', async () => undefined)),
  ]);
  await expect(trace('mail_search', {}, 'c\n"x', async () => {
    throw Object.assign(new Error('CANARY text'), { code: 'INVALID_CURSOR' });
  })).rejects.toThrow('CANARY text');
  const lines = read(path); const by = (client: string) => lines.find(line => line.client === client);
  expect(by('a').stages.embed).toBeGreaterThan(10); expect(Object.keys(by('a').stages)).toEqual(['embed']);
  expect(Object.keys(by('b').stages)).toEqual(['rank']);
  expect(by('cx')).toMatchObject({ ok: false, error: 'INVALID_CURSOR' });
  expect(readFileSync(path, 'utf8')).not.toContain('CANARY');
});
it('keeps one earlier file at the size limit', async () => {
  const path = join(root(), 'calls.jsonl'); writeFileSync(path, 'x'.repeat(TRACE_MAX_BYTES), { mode: 0o600 });
  await createCallTracer(path)('mail_search', {}, 'a', async () => ({}));
  expect(statSync(`${path}.1`).size).toBe(TRACE_MAX_BYTES); expect(read(path)).toHaveLength(1);
});
it('returns the tool result and warns once when the trace path is unsafe', async () => {
  const directory = root(); chmodSync(directory, 0o777); const path = join(directory, 'calls.jsonl');
  const warning = vi.spyOn(console, 'error').mockImplementation(() => undefined); const trace = createCallTracer(path);
  expect(await trace('mail_search', {}, 'a', async () => 'kept')).toBe('kept');
  expect(await trace('mail_search', {}, 'a', async () => 'kept')).toBe('kept');
  expect(warning).toHaveBeenCalledOnce(); expect(existsSync(path)).toBe(false);
});
