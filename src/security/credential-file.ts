/** Bearer credentials stay in private files, never command-line arguments. */
import { closeSync, constants, fstatSync, fsyncSync, openSync, readSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { assertPrivateStatePath, preparePrivateDirectory } from '../storage/private-state.js';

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
  const absolute = assertPrivateStatePath(path);
  const fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    checkDescriptor(fd);
    if (fstatSync(fd).size > MAX_BYTES) throw new Error('Invalid credential file');
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > MAX_BYTES) throw new Error('Invalid credential file');
    const token = bytes.subarray(0, length).toString('utf8').replace(/\n$/, '');
    if (!TOKEN.test(token)) throw new Error('Invalid credential file');
    return token;
  } finally { closeSync(fd); }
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
