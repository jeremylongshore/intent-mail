import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';

const root = mkdtempSync(join(tmpdir(), 'intentmail-analytics-session-'));
const mask = process.umask(); process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const { withAnalyticsArchive } = await import('./archive-session.js');
const { queryDuckDB, runDuckDB, initDuckDB, getDuckDB } = await import('./duckdb.js');
const { acquireArchiveFileLock } = await import('../storage/file-lock.js');
const children = new Set<ChildProcess>();
function child(mode: string) {
  const result = fork('tests/helpers/archive-lock-worker.ts', [mode], {
    execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { PATH: process.env.PATH, HOME: root, INTENTMAIL_DB_PATH: join(root, 'mail.db') },
  });
  children.add(result); return result;
}
async function message(process: ChildProcess) {
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 10000);
  try { return (await once(process, 'message', { signal: controller.signal }))[0]; }
  finally { clearTimeout(timer); }
}
afterEach(async () => {
  for (const process of children) if (process.exitCode === null && process.signalCode === null) {
    const exited = once(process, 'exit'); process.kill('SIGKILL'); await exited;
  }
  children.clear();
});
afterAll(() => { process.umask(mask); rmSync(root, { recursive: true, force: true }); });

describe('managed analytics archive sessions', () => {
  it('serializes local jobs, permits nested operations and recovers after failure', async () => {
    let unblock!: () => void;
    const gate = new Promise<void>(resolve => { unblock = resolve; });
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const order: string[] = [];
    const first = withAnalyticsArchive(async () => {
      order.push('first'); entered(); await gate;
      await withAnalyticsArchive(async () => {
        order.push('nested'); expect(await queryDuckDB('SELECT 7 AS value')).toEqual([{ value: 7 }]);
      });
      throw new Error('fixture failure');
    });
    const failed = expect(first).rejects.toThrow('fixture failure');
    await started;
    const second = withAnalyticsArchive(async () => { order.push('second'); return queryDuckDB('SELECT 8 AS value'); });
    expect(order).toEqual(['first']); unblock(); await failed;
    expect(await second).toEqual([{ value: 8 }]); expect(order).toEqual(['first', 'nested', 'second']);
  });

  it('refuses escaped work once its inherited session has ended', async () => {
    let unblock!: () => void; const gate = new Promise<void>(resolve => { unblock = resolve; });
    let escaped!: Promise<void>;
    await withAnalyticsArchive(async () => {
      escaped = gate.then(async () => {
        expect(() => queryDuckDB('SELECT 1')).toThrow('session has ended');
        expect(() => initDuckDB()).toThrow('session has ended');
        expect(() => getDuckDB()).toThrow('session has ended');
        expect(() => withAnalyticsArchive(async () => undefined)).toThrow('session has ended');
      });
    });
    unblock(); await escaped;
    expect(await withAnalyticsArchive(() => queryDuckDB('SELECT 9 AS value'))).toEqual([{ value: 9 }]);
  });

  it('closes the native connection before unlocking while the original process stays alive', async () => {
    const holder = child('analytics'); expect(await message(holder)).toEqual({ kind: 'held' });
    await expect(acquireArchiveFileLock(join(root, 'indexes', 'analytics.lock'), 0)).rejects.toMatchObject({ code: 'ARCHIVE_LOCK_UNAVAILABLE' });
    const released = message(holder); holder.send('release'); expect(await released).toEqual({ kind: 'released' });
    expect(holder.exitCode).toBeNull(); expect(holder.signalCode).toBeNull();
    expect(await message(child('read'))).toEqual({ kind: 'rows', rows: [{ value: 42 }] });
    await withAnalyticsArchive(() => runDuckDB('DELETE FROM session_fixture'));
    expect(await message(child('read'))).toEqual({ kind: 'rows', rows: [] });
  }, 20000);
});
