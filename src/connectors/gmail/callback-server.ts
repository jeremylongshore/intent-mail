/** Bounded loopback callback listener. Authorization codes never enter logs or HTML. */
import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { ConsentError } from '../../security/oauth-consent.js';
export interface CallbackResult { code?: string; error?: string }
export async function startCallbackServer(options: {
  port: number; state: string; timeoutMs?: number;
  receive: (result: CallbackResult) => Promise<void>; expired: () => void;
}): Promise<{ port: number; close: () => void }> {
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) throw new ConsentError('OAUTH_CONFIGURATION');
  let consumed = false;
  const lifecycle: { timer?: NodeJS.Timeout } = {};
  const expected = createHash('sha256').update(options.state).digest();
  const server = createServer(async (req, res) => {
    // A single-use listener must not leave a reusable socket in a browser pool.
    res.setHeader('Connection', 'close');
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    res.setHeader('Content-Type', 'text/plain; charset=utf-8'); res.setHeader('X-Content-Type-Options', 'nosniff');
    const reject = () => { res.writeHead(400); res.end('Invalid authorization callback'); };
    if (consumed || req.method !== 'GET' || !req.url || req.url.length > 8192 || req.headers.host !== `127.0.0.1:${(server.address() as AddressInfo | null)?.port}`) { reject(); return; }
    let url: URL;
    try { url = new URL(req.url, 'http://127.0.0.1'); } catch { reject(); return; }
    if (url.origin !== 'http://127.0.0.1' || url.pathname !== '/oauth/callback' || url.searchParams.getAll('state').length !== 1 ||
        url.searchParams.getAll('code').length > 1 || url.searchParams.getAll('error').length > 1) { reject(); return; }
    const state = url.searchParams.get('state') ?? '';
    const code = url.searchParams.get('code'); const error = url.searchParams.get('error');
    if (!/^[A-Za-z0-9_-]{43}$/.test(state) || !timingSafeEqual(expected, createHash('sha256').update(state).digest()) ||
        (!code && !error) || (code && error) || (code?.length ?? 0) > 4096) { reject(); return; }
    consumed = true;
    try {
      await options.receive({ code: code ?? undefined, error: error ? 'denied' : undefined });
      res.writeHead(200); res.end('Authorization completed. Return to IntentMail to check account status.');
    } catch { res.writeHead(400); res.end('Authorization could not be completed. Start a new authorization session.'); }
    finally { if (lifecycle.timer) clearTimeout(lifecycle.timer); server.close(); server.closeIdleConnections(); }
  });
  server.headersTimeout = 10_000; server.requestTimeout = 60_000; server.maxHeadersCount = 32;
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(options.port, '127.0.0.1', resolve); });
  const close = () => { if (lifecycle.timer) clearTimeout(lifecycle.timer); consumed = true; server.closeAllConnections(); server.close(); };
  lifecycle.timer = setTimeout(() => { close(); options.expired(); }, options.timeoutMs ?? 300_000);
  return { port: (server.address() as AddressInfo).port, close };
}
