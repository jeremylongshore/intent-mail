import { afterAll, describe, expect, it, vi } from 'vitest';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readPrivateText, resolveSecret, resolveSecretSync } from './secret-source.js';
const root = mkdtempSync(join(tmpdir(), 'intentmail-secret-source-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let count = 0;
function command(script: string) {
  const path = join(root, `command-${++count}`);
  writeFileSync(path, `#!${process.execPath}\n${script}`, { mode: 0o700 });
  return { kind: 'command' as const, path };
}
describe('private headless secret sources', () => {
  it('reads only named, private systemd credentials from the unit credential directory', async () => {
    const directory = join(root, 'credentials'); mkdirSync(directory, { mode: 0o700 });
    const path = join(directory, 'imap-password'); writeFileSync(path, 'synthetic systemd secret\n', { mode: 0o400 });
    const ref = { kind: 'systemd' as const, name: 'imap-password' };
    const env = { CREDENTIALS_DIRECTORY: directory, IMAP_PASSWORD: 'UNRELATED_CANARY' };
    expect(resolveSecretSync(ref, env)).toBe('synthetic systemd secret');
    await expect(resolveSecret(ref, env)).resolves.toBe('synthetic systemd secret');
    expect(() => resolveSecretSync({ ...ref, name: '../imap-password' } as never, env)).toThrow('unsafe');
    chmodSync(directory, 0o500);
    expect(resolveSecretSync(ref, env)).toBe('synthetic systemd secret');
    chmodSync(directory, 0o755);
    expect(() => resolveSecretSync(ref, env)).toThrow('unsafe');
  });

  it('reads only private single-link files and notices revocation without restart', async () => {
    const path = join(root, 'password'); writeFileSync(path, 'synthetic password\n', { mode: 0o600 });
    const ref = { kind: 'file' as const, path };
    expect(resolveSecretSync(ref)).toBe('synthetic password');
    chmodSync(path, 0o400); await expect(resolveSecret(ref)).resolves.toBe('synthetic password');
    chmodSync(path, 0o644); expect(() => readPrivateText(path)).toThrow('unsafe');
    chmodSync(path, 0o600); const alias = join(root, 'alias'); linkSync(path, alias);
    await expect(resolveSecret(ref)).rejects.toThrow('unsafe'); unlinkSync(alias);
    symlinkSync(path, alias); expect(() => readPrivateText(alias)).toThrow('unsafe'); unlinkSync(alias);
    unlinkSync(path); await expect(resolveSecret(ref)).rejects.toThrow('revoked');
  });
  it('executes without a shell, arguments or inherited mailbox/API/Node-injection secrets', async () => {
    const ref = command('process.stdout.write(JSON.stringify({argv:process.argv,env:process.env}))');
    const env = { PATH: '/usr/bin:/bin', IMAP_PASSWORD: 'PASSWORD_CANARY', OPENAI_API_KEY: 'API_CANARY', NODE_OPTIONS: '--require=bad-injection' };
    for (const raw of [resolveSecretSync(ref, env), await resolveSecret(ref, env)]) {
      const value = JSON.parse(raw); expect(value.argv).toEqual([process.execPath, ref.path]);
      expect(value.env).toEqual({ PATH: '/usr/bin:/bin' });
      expect(raw).not.toContain('CANARY');
    }
  });
  it('contains child stdout/stderr and rejects excessive output, arguments and multiline values', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const ref = command('process.stdout.write("OUTPUT_CANARY"); process.stderr.write("ERROR_CANARY"); process.exit(1)');
      for (const call of [() => resolveSecretSync(ref), () => resolveSecret(ref)]) {
        try { await call(); throw new Error('Expected rejection'); }
        catch (error) {
          expect(String(error)).toBe('Error: Secret source is missing, unsafe, revoked or invalid');
          expect(error).not.toHaveProperty('cause'); expect(error).not.toHaveProperty('stderr');
        }
      }
      await expect(resolveSecret(command('process.stdout.write("x".repeat(70000))'))).rejects.toThrow('invalid');
      expect(() => resolveSecretSync(command('process.stdout.write("a\\nb")'))).toThrow('invalid');
      await expect(resolveSecret({ ...ref, args: ['SECRET_ARG'] } as never)).rejects.toThrow('invalid');
      expect(log).not.toHaveBeenCalled();
    } finally { log.mockRestore(); }
  });
  it('kills an unresponsive helper at its deadline without emitting diagnostics', async () => {
    const started = Date.now();
    await expect(resolveSecret(command('process.on("SIGTERM",()=>{}); setInterval(()=>{},1000)'))).rejects.toThrow('invalid');
    expect(Date.now() - started).toBeLessThan(20000);
  }, 22000);
});
