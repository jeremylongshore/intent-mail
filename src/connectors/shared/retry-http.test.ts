import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DEFAULT_RETRY_POLICY, fetchWithRetry } from './retry.js';

let server: Server | undefined;
async function endpoint(handler: RequestListener) {
  server = createServer(handler);
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
afterEach(async () => {
  server?.closeAllConnections();
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
  server = undefined;
});
const policy = { ...DEFAULT_RETRY_POLICY, maxRetries: 2, baseDelayMs: 0, maxDelayMs: 0, maxElapsedMs: 2000 };

describe('bounded retry over actual loopback HTTP', () => {
  it('recovers from a closed socket and transient service failure without exceeding the attempt bound', async () => {
    let requests = 0;
    const url = await endpoint((request, response) => {
      requests++;
      if (requests === 1) { request.socket.destroy(); return; }
      if (requests === 2) { response.writeHead(503, { 'Retry-After': '0' }); response.end('synthetic unavailable'); return; }
      response.end('synthetic ready');
    });
    const result = await fetchWithRetry(signal => fetch(url, { signal }), policy);
    expect(await result.text()).toBe('synthetic ready'); expect(requests).toBe(3);
  });

  it('releases a throttled request while an independent healthy request completes', async () => {
    let throttled = 0; let healthy = 0;
    const url = await endpoint((request, response) => {
      if (request.url === '/throttled') {
        throttled++; response.writeHead(429, { 'Retry-After': '3600' }); response.end('synthetic quota');
      } else { healthy++; response.end('synthetic ready'); }
    });
    const [failed, succeeded] = await Promise.allSettled([
      fetchWithRetry(signal => fetch(url + '/throttled', { signal }), policy),
      fetchWithRetry(signal => fetch(url + '/healthy', { signal }), policy),
    ]);
    expect(failed).toMatchObject({ status: 'rejected', reason: { code: 'HTTP_RETRY_DEFERRED', status: 429 } });
    expect(succeeded.status).toBe('fulfilled');
    if (succeeded.status === 'fulfilled') expect(await succeeded.value.text()).toBe('synthetic ready');
    expect(throttled).toBe(1); expect(healthy).toBe(1);
  });

  it('aborts a hung real fetch and closes its socket', async () => {
    let close!: () => void; let requests = 0;
    const closed = new Promise<void>(resolve => { close = resolve; });
    const url = await endpoint(request => { requests++; request.socket.on('close', close); });
    await expect(fetchWithRetry(signal => fetch(url, { signal }), { ...policy, maxElapsedMs: 500 }))
      .rejects.toMatchObject({ name: 'TimeoutError' });
    await closed;
    expect(requests).toBe(1);
  }, 5000);
});
