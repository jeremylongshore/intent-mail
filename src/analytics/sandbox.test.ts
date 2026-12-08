import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, readlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { runAnalyticsSandbox } from './sandbox.js';

const root = mkdtempSync(join(tmpdir(), 'intentmail-os-isolation-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
function script(name: string, code: string): string {
  const path = join(root, `${name}.mjs`); writeFileSync(path, code, { mode: 0o600 }); return path;
}
const healthy = JSON.stringify({ sql: 'SELECT 7 AS healthy', limit: 1, emails: [], attachments: [] });

describe('real OS analytics isolation, independent of DuckDB settings', () => {
  it('denies host secrets, parent processes, inherited environment and host networking to arbitrary worker code', async () => {
    const secret = join(root, 'secret'); writeFileSync(secret, 'SYNTHETIC_HOST_SECRET', { mode: 0o600 });
    const previous = process.env.INTENTMAIL_SANDBOX_CANARY;
    process.env.INTENTMAIL_SANDBOX_CANARY = 'SYNTHETIC_INHERITED_SECRET';
    const server = createServer((_req, res) => { res.end('private'); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const probe = script('probe', `
        import fs from 'node:fs'; import net from 'node:net';
        let text=''; for await(const c of process.stdin) text+=c;
        const p=JSON.parse(text);
        const readable=path=>{try{fs.readFileSync(path);return true}catch{return false}};
        const writable=path=>{try{fs.writeFileSync(path,'x');return true}catch{return false}};
        const reachable=await new Promise(resolve=>{const s=net.connect({host:'127.0.0.1',port:p.port});
          s.on('connect',()=>{s.destroy();resolve(true)});s.on('error',()=>resolve(false));s.setTimeout(1000,()=>{s.destroy();resolve(false)});});
        const tmp=fs.statfsSync('/tmp');
        console.log(JSON.stringify({secret:readable(p.secret),parent:readable('/proc/'+p.pid+'/environ'),
          throughInit:readable('/proc/1/root'+p.secret),environment:process.env.INTENTMAIL_SANDBOX_CANARY??null,
          netNamespace:fs.readlinkSync('/proc/self/ns/net'),reachable,appWritable:writable('/app/injected'),
          devWritable:writable('/dev/injected'),packageExtras:readable('/app/node_modules/@duckdb/node-api/lib/index.d.ts'),
          tmpBytes:tmp.blocks*tmp.bsize,limits:fs.readFileSync('/proc/self/limits','utf8')}));
      `);
      const result = JSON.parse(await runAnalyticsSandbox(JSON.stringify({ secret, pid: process.pid,
        port: (server.address() as AddressInfo).port }), probe));
      expect(result).toMatchObject({ secret: false, parent: false, throughInit: false, environment: null,
        reachable: false, appWritable: false, devWritable: false, packageExtras: false });
      expect(result.netNamespace).not.toBe(readlinkSync('/proc/self/ns/net'));
      expect(result.tmpBytes).toBeLessThanOrEqual(16 * 1024 * 1024);
      expect(result.limits).toMatch(/Max address space\s+2147483648\s+2147483648/);
      expect(result.limits).toMatch(/Max cpu time\s+10\s+10/);
      // The actual connect attempt above must fail. Host discovery may probe
      // this host listener, so its total inbound count cannot measure worker egress.
    } finally {
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
      if (previous === undefined) delete process.env.INTENTMAIL_SANDBOX_CANARY;
      else process.env.INTENTMAIL_SANDBOX_CANARY = previous;
    }
  });
  it('kills stalled and noisy workers, rejects failed startup and remains usable', async () => {
    await expect(runAnalyticsSandbox('{}', script('stalled', 'setInterval(()=>{},1000)'), 300)).rejects.toThrow('timed out');
    await expect(runAnalyticsSandbox('{}', script('noisy', "process.stdout.write('x'.repeat(3*1024*1024))"))).rejects.toThrow('result budget');
    await expect(runAnalyticsSandbox('{}', join(root, 'missing.js'))).rejects.toMatchObject({ code: 'ANALYTICS_ISOLATION_UNAVAILABLE' });
    await expect(runAnalyticsSandbox('{}', script('crash', 'process.abort()'))).rejects.toMatchObject({ code: 'ANALYTICS_ISOLATION_UNAVAILABLE' });
    expect(JSON.parse(await runAnalyticsSandbox(healthy))).toEqual([{ healthy: 7 }]);
  });
  it('uses the built worker and preserves non-ASCII data across stdin chunks', async () => {
    const subject = 'é🦊'.repeat(12000);
    const data = { sql: 'SELECT subject FROM emails_analytics', limit: 1,
      emails: [{ id: 1, account_id: 1, provider_message_id: 'one', thread_id: null, from_address: 'fixture@example.invalid',
        from_name: null, subject, snippet: null, date: '2026-01-01', received_at: null, flags: '', size_bytes: 0,
        has_attachments: 0, labels: '[]' }], attachments: [] };
    expect(JSON.parse(await runAnalyticsSandbox(JSON.stringify(data)))).toEqual([{ subject }]);
  });
  it('fails closed on unsupported platforms before launching native work', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
    let result: Promise<string>;
    try {
      Object.defineProperty(process, 'platform', { value: 'unsupported' });
      result = runAnalyticsSandbox(healthy);
    } finally { Object.defineProperty(process, 'platform', descriptor); }
    await expect(result).rejects.toMatchObject({ code: 'ANALYTICS_ISOLATION_UNAVAILABLE' });
  });
});
