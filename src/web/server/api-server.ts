/** Authenticated loopback HTTP API. Remote use goes through an SSH tunnel. */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { ZodError } from 'zod';
import { route, type ApiRequest } from './router.js';
import { DisclosureDeniedError } from '../../security/content-policy.js';
import { AccessDeniedError, withAccessToken } from '../../security/access.js';

export interface ApiServerOptions {
  port?: number;
  host?: string;
  corsOrigin?: string;
}
const BODY_LIMIT = 1_048_576;
class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
function configuration(options: ApiServerOptions): { host: string; origin: string } {
  const host = options.host ?? '127.0.0.1';
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) throw new Error('Non-loopback HTTP requires transport protection; use a loopback bind and an SSH tunnel');
  const origin = options.corsOrigin ?? process.env.INTENTMAIL_WEB_ORIGIN ?? 'http://localhost:3000';
  const parsed = new URL(origin);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin || parsed.username || parsed.password) throw new Error('A single explicit browser origin is required');
  return { host, origin };
}
function bearer(req: IncomingMessage): string {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !/^Bearer im1_[A-Za-z0-9_-]{43}$/.test(header)) throw new AccessDeniedError();
  return header.slice(7);
}
function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []; let size = 0; let settled = false;
    const fail = (error: Error) => { if (!settled) { settled = true; reject(error); } };
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > BODY_LIMIT) { fail(new HttpError(413, 'Request body too large')); req.resume(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new HttpError(400, 'Invalid JSON body')); }
    });
    req.on('aborted', () => fail(new HttpError(400, 'Incomplete request body')));
    req.on('error', fail);
  });
}
export function createApiServer(options: ApiServerOptions = {}): Server {
  const { origin } = configuration(options);
  // Bounded fixed windows: peer admission also covers invalid credentials.
  const windows = new Map<string, { until: number; count: number }>();
  let active = 0;
  function admit(key: string, limit: number): void {
    const now = Date.now();
    for (const [k, w] of windows) if (w.until <= now) windows.delete(k);
    let window = windows.get(key);
    if (!window) {
      if (windows.size >= 1024) throw new HttpError(429, 'Request capacity reached');
      window = { until: now + 60_000, count: 0 }; windows.set(key, window);
    }
    if (++window.count > limit) throw new HttpError(429, 'Request rate exceeded');
  }
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Vary', 'Origin');
    let admitted = false;
    try {
      admit(`peer:${req.socket.remoteAddress}`, 300);
      const host = new URL(`http://${req.headers.host ?? ''}`).hostname;
      if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) throw new HttpError(403, 'Host not allowed');
      if (req.headers.origin !== undefined && req.headers.origin !== origin) throw new HttpError(403, 'Origin not allowed');
      if (req.headers.origin === origin) res.setHeader('Access-Control-Allow-Origin', origin);
      if (req.method === 'OPTIONS') {
        if (req.headers.origin !== origin || !['GET', 'POST'].includes(String(req.headers['access-control-request-method']))) throw new HttpError(403, 'Preflight not allowed');
        const headers = String(req.headers['access-control-request-headers'] ?? '').toLowerCase().split(',').map(h => h.trim()).filter(Boolean);
        if (headers.some(h => !['authorization', 'content-type'].includes(h))) throw new HttpError(403, 'Preflight not allowed');
        res.setHeader('Access-Control-Allow-Methods', 'GET,POST');
        res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type');
        res.writeHead(204); res.end(); return;
      }
      if (!['GET', 'POST'].includes(req.method ?? '')) throw new HttpError(405, 'Method not allowed');
      const token = bearer(req);
      admit(`token:${createHash('sha256').update(token).digest('hex')}`, 120);
      if (active >= 16) throw new HttpError(429, 'Request capacity reached');
      active++; admitted = true;
      const result = await withAccessToken(token, async () => {
        if (req.method === 'POST') {
          if (!/^application\/json(?:\s*;.*)?$/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'JSON content type required');
          if (req.headers['content-length'] && (!/^\d+$/.test(req.headers['content-length']) || Number(req.headers['content-length']) > BODY_LIMIT)) throw new HttpError(413, 'Request body too large');
        }
        if ((req.url?.length ?? 0) > 8192) throw new HttpError(414, 'Request URL too long');
        const url = new URL(req.url ?? '/', 'http://localhost');
        const query: Record<string, string> = Object.create(null);
        for (const [key, value] of url.searchParams) {
          if (Object.hasOwn(query, key)) throw new HttpError(400, 'Duplicate query parameter');
          query[key] = value;
        }
        const body = req.method === 'POST' ? await readBody(req) : undefined;
        const request: ApiRequest = { method: req.method!, path: url.pathname, query, body };
        return route(request);
      }, 'http');
      if (!res.destroyed) { res.writeHead(result.status); res.end(JSON.stringify(result.body)); }
    } catch (error) {
      const searchErrors = {
        INVALID_QUERY: { status: 400, message: 'Invalid search query. Check operators, quotes and limits.' },
        INVALID_CURSOR: { status: 400, message: 'Invalid or expired search cursor. Run your search again.' },
        SEARCH_BUDGET_EXCEEDED: { status: 429, message: 'Search capacity exceeded. Narrow your query or retry after results expire.' },
      };
      const code = error instanceof Error && 'code' in error ? String(error.code) : '';
      const searchError = Object.hasOwn(searchErrors, code) ? searchErrors[code as keyof typeof searchErrors] : undefined;
      const status = error instanceof DisclosureDeniedError ? 403 : error instanceof AccessDeniedError ? 401 : error instanceof HttpError ? error.status : error instanceof ZodError ? 400 : searchError?.status ?? 500;
      const message = error instanceof DisclosureDeniedError ? 'Account disclosure policy denies this destination' : error instanceof AccessDeniedError ? 'Access denied' : error instanceof HttpError ? error.message : searchError?.message ?? (status === 400 ? 'Invalid request' : 'Request failed');
      if (!res.destroyed) {
        if (status === 429) res.setHeader('Retry-After', '60');
        if (status === 401) res.setHeader('WWW-Authenticate', 'Bearer');
        res.setHeader('Connection', 'close');
        res.writeHead(status); res.end(JSON.stringify({ error: message, ...(searchError ? { code } : {}) }));
      }
      req.resume();
    } finally { if (admitted) active--; }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 40;
  server.maxConnections = 64;
  server.setTimeout(60_000, socket => socket.destroy());
  return server;
}
export async function startApiServer(options: ApiServerOptions = {}): Promise<Server> {
  const { host } = configuration(options); // Refuse unsafe binds before opening private state.
  const { initDatabase } = await import('../../storage/database.js');
  const { runMigrations } = await import('../../storage/migrations.js');
  await initDatabase(); runMigrations();
  const port = options.port ?? (Number(process.env.INTENTMAIL_WEB_PORT) || 4787);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid API port');
  const server = createApiServer(options);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.removeListener('error', reject); resolve(); });
  });
  console.error(`IntentMail authenticated web API listening on loopback port ${port}`);
  return server;
}
