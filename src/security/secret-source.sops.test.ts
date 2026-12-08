/** Optional installed-tool qualification; no cloud keys or live mailbox secrets. */
import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveSecret, resolveSecretSync } from './secret-source.js';
const installed = (name: string) => (process.env.PATH ?? '').split(':').some(dir => existsSync(join(dir, name)));
it.skipIf(!installed('sops') || !installed('age-keygen'))('decrypts a real SOPS/age reference and fails after the escrow key is removed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'intentmail-sops-'));
  try {
    const ageFile = join(root, 'age.key'); const plain = join(root, 'fixture.json'); const encrypted = join(root, 'fixture.sops.json');
    const env = { PATH: process.env.PATH ?? '', HOME: root, SOPS_AGE_KEY_FILE: ageFile };
    execFileSync('age-keygen', ['-o', ageFile], { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 });
    chmodSync(ageFile, 0o600);
    const recipient = execFileSync('age-keygen', ['-y', ageFile], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 }).trim();
    writeFileSync(plain, JSON.stringify({ PASSWORD: 'SOPS_PASSWORD_CANARY', OTHER: 'UNSELECTED_CANARY' }), { mode: 0o600 });
    const ciphertext = execFileSync('sops', ['--encrypt', '--age', recipient, '--input-type', 'json', '--output-type', 'json', plain],
      { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000, maxBuffer: 65536 });
    writeFileSync(encrypted, ciphertext, { mode: 0o600 }); unlinkSync(plain);
    const ref = { kind: 'sops' as const, path: encrypted, key: 'PASSWORD' };
    expect(resolveSecretSync(ref, env)).toBe('SOPS_PASSWORD_CANARY');
    await expect(resolveSecret(ref, env)).resolves.toBe('SOPS_PASSWORD_CANARY');
    expect(ciphertext.toString()).not.toContain('SOPS_PASSWORD_CANARY');
    unlinkSync(ageFile);
    await expect(resolveSecret(ref, env)).rejects.toMatchObject({ code: 'SECRET_UNAVAILABLE' });
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30000);
