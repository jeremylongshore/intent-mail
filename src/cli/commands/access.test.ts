import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'intentmail-access-cli-'));
const oldMask = process.umask();
process.env.INTENTMAIL_DB_PATH = join(root, 'mail.db');
const { initDatabase, getDatabase, closeDatabase } = await import('../../storage/database.js');
beforeAll(async () => {
  const { runMigrations } = await import('../../storage/migrations.js');
  await initDatabase(); runMigrations();
  getDatabase().exec("INSERT INTO accounts (id, provider, backend, email) VALUES (1, 'imap', 'imap', 'cli@example.invalid')");
  closeDatabase(); process.umask(oldMask);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function cli(...args: string[]): string {
  return execFileSync(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', 'access', ...args], {
    encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, INTENTMAIL_DB_PATH: join(root, 'mail.db') },
  });
}

describe('local credential administration', () => {
  it('issues a private read-only credential, lists metadata and revokes it without printing secrets', () => {
    const path = join(root, 'client-token');
    const output = cli('issue', '--label', 'synthetic CLI', '--accounts', '1', '--file', path);
    const grant = JSON.parse(output);
    const token = readFileSync(path, 'utf8').trim();
    expect(grant).toMatchObject({ accountIds: [1], capabilities: ['read'], revokedAt: null });
    expect(output).not.toContain(token);
    const list = cli('list');
    expect(JSON.parse(list)).toHaveLength(1);
    expect(list).not.toContain(token);
    expect(list).not.toContain('token_hash');
    expect(JSON.parse(cli('revoke', grant.id))).toEqual({ id: grant.id, revoked: true });
    expect(JSON.parse(cli('list'))[0].revokedAt).toEqual(expect.any(Number));
  }, 30_000);

  it('rolls back issuance on file collisions and rejects invalid accounts/capabilities', () => {
    const path = join(root, 'collision-token');
    cli('issue', '--label', 'collision fixture', '--accounts', '1', '--file', path);
    const count = JSON.parse(cli('list')).length;
    const before = readFileSync(path, 'utf8');
    for (const args of [
      ['--accounts', '1', '--file', path],
      ['--accounts', '1,999', '--file', join(root, 'unknown')],
      ['--accounts', '1', '--file', join(root, 'wildcard'), '--capabilities', '*'],
      ['--accounts', '1', '--file', join(root, 'expired'), '--days', '0'],
    ]) expect(() => cli('issue', '--label', 'invalid', ...args)).toThrow();
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(JSON.parse(cli('list'))).toHaveLength(count);
  }, 30_000);
});
