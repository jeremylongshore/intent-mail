/** Bearer credentials stay in private files, never command-line arguments. */
import { closeSync, constants, fstatSync, fsyncSync, openSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { assertPrivateStatePath, preparePrivateDirectory } from '../storage/private-state.js';
import { readPrivateText } from './secret-source.js';

const TOKEN = /^im1_[A-Za-z0-9_-]{43}$/;
const MAX_BYTES = 128;
function checkDescriptor(fd: number): void {
  const stat = fstatSync(fd);
  if (process.getuid === undefined || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o600 || !stat.isFile() || stat.nlink !== 1) {
    throw new Error('Credential file must be a private owned regular file with one link');
  }
}
export function readAccessTokenFile(path = process.env.INTENTMAIL_ACCESS_TOKEN_FILE): string {
  if (!path) throw new Error('INTENTMAIL_ACCESS_TOKEN_FILE is required');
  let token: string;
  try { token = readPrivateText(path, MAX_BYTES).replace(/\n$/, ''); }
  catch { throw new Error('Invalid credential file'); }
  if (!TOKEN.test(token)) throw new Error('Invalid credential file');
  return token;
}
/** Exclusive creation prevents overwriting an existing credential or other file. */
export function writeAccessTokenFile(path: string, token: string): void {
  if (!TOKEN.test(token)) throw new Error('Invalid credential');
  const absolute = assertPrivateStatePath(path);
  preparePrivateDirectory(dirname(absolute));
  const fd = openSync(absolute, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    checkDescriptor(fd);
    writeFileSync(fd, `${token}\n`, 'utf8');
    fsyncSync(fd);
  } finally { closeSync(fd); }
}
