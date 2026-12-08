/** OS-owner-only maintenance. No transport/tool exposes archive key rotation. */
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fsyncSync, openSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { getDatabase } from './database.js';
import { assertPrivateStatePath, preparePrivateDirectory } from './private-state.js';
import { getMasterKey, resolveArchiveKey, encryptWithKey, decryptWithKey, keyCheck } from './token-crypto.js';
import { readSecretReference } from '../security/secret-source.js';
import { hasAccessContext } from '../security/access.js';

export function createArchiveKeyFile(path: string): void {
  if (hasAccessContext()) throw new Error('Archive key maintenance requires the local OS owner');
  const target = assertPrivateStatePath(path); preparePrivateDirectory(dirname(target));
  const fd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, randomBytes(32).toString('hex') + '\n'); fsyncSync(fd); }
  finally { closeSync(fd); }
}
export function rotateArchiveKey(referenceFile: string): { accounts: number; rotated: true; restartRequired: true } {
  if (hasAccessContext()) throw new Error('Archive key maintenance requires the local OS owner');
  const next = resolveArchiveKey(readSecretReference(referenceFile));
  const db = getDatabase();
  return db.transaction(() => {
    const old = getMasterKey();
    if (old.equals(next)) throw new Error('Replacement key must differ from the current key');
    const rows = db.prepare('SELECT id,access_token,refresh_token FROM accounts WHERE access_token IS NOT NULL OR refresh_token IS NOT NULL').all() as { id: number; access_token: string | null; refresh_token: string | null }[];
    const update = db.prepare('UPDATE accounts SET access_token=?,refresh_token=?,token_enc_version=1 WHERE id=?');
    for (const row of rows) {
      const rekey = (value: string | null) => value === null ? null : encryptWithKey(decryptWithKey(value, old), next);
      update.run(rekey(row.access_token), rekey(row.refresh_token), row.id);
    }
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='oauth_sessions'").get()) {
      db.prepare("UPDATE oauth_sessions SET status='expired',verifier=NULL WHERE status IN ('pending','exchanging')").run();
    }
    db.prepare("UPDATE credential_key_state SET key_check=?,updated_at=datetime('now') WHERE singleton=1").run(keyCheck(next));
    return { accounts: rows.length, rotated: true as const, restartRequired: true as const };
  }).immediate();
}
