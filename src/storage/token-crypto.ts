/** AES-GCM OAuth token encryption. Keys are resolved fresh; missing keys never regenerate. */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getDatabase, isDatabaseOpen } from './database.js';
import { readSecretReference, resolveSecretSync, type SecretReference } from '../security/secret-source.js';

const ENC_PREFIX = 'enc:v1:';
const CHECK_TEXT = 'intentmail:archive-key-check:v1';
export class ArchiveKeyError extends Error {
  readonly code = 'ARCHIVE_KEY_UNAVAILABLE';
  constructor() { super('Archive key is missing, unsafe or incorrect; restore the configured key or finish key rotation'); }
}
export function configuredKeyReference(): SecretReference {
  const refs = [process.env.INTENTMAIL_MASTER_KEY_REFERENCE_FILE, process.env.INTENTMAIL_MASTER_KEY_FILE, process.env.INTENTMAIL_MASTER_KEY]
    .filter(value => value !== undefined);
  if (refs.length > 1 || refs.some(value => !value?.trim())) throw new ArchiveKeyError();
  if (process.env.INTENTMAIL_MASTER_KEY_REFERENCE_FILE) return readSecretReference(process.env.INTENTMAIL_MASTER_KEY_REFERENCE_FILE);
  if (process.env.INTENTMAIL_MASTER_KEY_FILE) return { kind: 'file', path: process.env.INTENTMAIL_MASTER_KEY_FILE };
  if (process.env.INTENTMAIL_MASTER_KEY !== undefined) return { kind: 'env', name: 'INTENTMAIL_MASTER_KEY' };
  return { kind: 'file', path: join(process.env.INTENTMAIL_CONFIG_DIR || join(homedir(), '.config', 'intentmail'), 'master.key') };
}
export function resolveArchiveKey(reference: SecretReference): Buffer {
  try {
    const raw = resolveSecretSync(reference).trim();
    if (/^[a-fA-F0-9]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
    if (/^[A-Za-z0-9+/]{43}=$/.test(raw) && Buffer.from(raw, 'base64').length === 32) return Buffer.from(raw, 'base64');
    // Keep the historical environment passphrase derivation for existing archives only.
    if (reference.kind === 'env' && raw) return scryptSync(raw, 'intentmail.token-crypto.v1', 32);
    throw new ArchiveKeyError();
  } catch { throw new ArchiveKeyError(); }
}
export function encryptWithKey(plaintext: string, key: Buffer): string {
  const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `${ENC_PREFIX}${iv.toString('base64url')}:${cipher.getAuthTag().toString('base64url')}:${ct.toString('base64url')}`;
}
export function decryptWithKey(value: string, key: Buffer): string {
  if (!value.startsWith('enc:')) return value; // Explicit legacy plaintext migration.
  try {
    if (!isEncrypted(value)) throw new ArchiveKeyError();
    const parts = value.slice(ENC_PREFIX.length).split(':');
    if (parts.length !== 3 || !parts.every(part => /^[A-Za-z0-9_-]*$/.test(part))) throw new ArchiveKeyError();
    const [iv, tag, ct] = parts.map(part => Buffer.from(part, 'base64url'));
    if (iv.length !== 12 || tag.length !== 16 || parts.some((part, index) => [iv, tag, ct][index].toString('base64url') !== part)) throw new ArchiveKeyError();
    const decipher = createDecipheriv('aes-256-gcm', key, iv); decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch { throw new ArchiveKeyError(); }
}
/** Database binding prevents a stale process from writing old-key ciphertext after rotation. */
export function assertArchiveKey(key: Buffer): void {
  if (!isDatabaseOpen()) return;
  const db = getDatabase();
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='credential_key_state'").get()) return;
  const validate = () => {
    const row = db.prepare('SELECT key_check FROM credential_key_state WHERE singleton=1').get() as { key_check: string } | undefined;
    if (row) {
      if (decryptWithKey(row.key_check, key) !== CHECK_TEXT) throw new ArchiveKeyError();
      return;
    }
    if (db.readonly) throw new ArchiveKeyError();
    // Before adopting a legacy archive, prove all existing ciphertext uses this key.
    const rows = db.prepare('SELECT access_token,refresh_token FROM accounts').iterate() as Iterable<{ access_token: string | null; refresh_token: string | null }>;
    for (const row of rows) for (const token of [row.access_token, row.refresh_token]) if (token) decryptWithKey(token, key);
    db.prepare('INSERT INTO credential_key_state(singleton,key_check) VALUES(1,?)').run(encryptWithKey(CHECK_TEXT, key));
  };
  if (db.inTransaction) validate();
  else if (db.readonly) db.transaction(validate).deferred();
  else db.transaction(validate).immediate();
}
export function keyCheck(key: Buffer): string { return encryptWithKey(CHECK_TEXT, key); }
export function getMasterKey(): Buffer {
  try { const key = resolveArchiveKey(configuredKeyReference()); assertArchiveKey(key); return key; }
  catch { throw new ArchiveKeyError(); }
}
/** Compatibility for callers/tests from v0.5.1. There is deliberately no key cache. */
export function _resetMasterKeyCache(): void { /* no cached secret */ }
export function isEncrypted(value: string): boolean { return value.startsWith(ENC_PREFIX); }
export function encryptToken(plaintext: string): string {
  const key = getMasterKey();
  if (plaintext.startsWith('enc:')) { decryptWithKey(plaintext, key); return plaintext; }
  return encryptWithKey(plaintext, key);
}
export function decryptToken(value: string): string {
  if (!value.startsWith('enc:')) return value;
  return decryptWithKey(value, getMasterKey());
}
export function encryptNullable(value: string | null | undefined): string | null { return value == null || value === '' ? null : encryptToken(value); }
export function decryptNullable(value: string | null | undefined): string | null { return value == null || value === '' ? null : decryptToken(value); }
