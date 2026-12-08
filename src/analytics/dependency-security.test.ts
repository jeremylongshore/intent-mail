import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { testTls } from '../../tests/helpers/imap-server.js';

const require = createRequire(import.meta.url);

describe('security dependency compatibility', () => {
  it('preserves literal escaping and the matcher APIs used by lint and mutation tooling', () => {
    const { minimatch, escape, Minimatch, match } = require('minimatch') as typeof import('minimatch');
    for (const literal of ['mail[1].ts', 'mail*.ts', 'a{b,c}.ts', '!mail.ts', 'mail?.ts']) {
      const escaped = escape(literal, { magicalBraces: true });
      expect(minimatch(literal, escaped)).toBe(true);
      expect(minimatch('unrelated.ts', escaped)).toBe(false);
    }
    expect(new Minimatch('src/**/*.ts').match('src/rules/engine.ts')).toBe(true);
    expect(match(['a.ts', 'a.js'], '*.ts')).toEqual(['a.ts']);
  });

  it('keeps ignored private assets out of the Workbox precache even under a path containing braces', async () => {
    const { getManifest } = require('workbox-build') as typeof import('workbox-build');
    const dir = mkdtempSync(join(tmpdir(), 'intentmail-{pwa}-'));
    try {
      mkdirSync(join(dir, 'private'));
      writeFileSync(join(dir, 'app.js'), 'console.log("synthetic")');
      writeFileSync(join(dir, 'private', 'excluded.js'), 'synthetic excluded data');
      const result = await getManifest({ globDirectory: dir, globPatterns: ['**/*.js'], globIgnores: ['**/private/**'] });
      expect(result.warnings).toEqual([]);
      expect(result.manifestEntries.map(row => row.url)).toEqual(['app.js']);
      expect(result.manifestEntries[0].revision).toMatch(/^[0-9a-f]{32}$/);
    } finally { rmSync(dir, { recursive: true }); }
  }, 20_000); // Cold Workbox imports under coverage can exceed the unit-test timeout.

  it('honors custom CA trust while rejecting untrusted TLS with the patched HTTP client', async () => {
    const { Agent, request } = require('undici') as typeof import('undici');
    const cert = testTls(); const server = createServer(cert, (_req, res) => { res.end('synthetic'); });
    const trusted = new Agent({ connect: { ca: cert.cert } });
    const untrusted = new Agent();
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
      await expect(request(url, { dispatcher: untrusted })).rejects.toThrow();
      const result = await request(url, { dispatcher: trusted });
      expect(await result.body.text()).toBe('synthetic');
    } finally {
      await Promise.all([trusted.close(), untrusted.close()]);
      await new Promise<void>(resolve => server.close(() => resolve())); cert.cleanup();
    }
  });
});
