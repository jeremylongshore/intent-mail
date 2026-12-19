/** Headless secret references. Never propagate child output or OS error details. */
import { execFile, execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { assertSafeStatePath } from '../storage/private-state.js';

const absolute = z.string().max(4096).refine(isAbsolute);
const name = z.string().regex(/^[A-Za-z_][A-Za-z_0-9]*$/).max(256);
export const SecretReferenceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('env'), name }).strict(),
  z.object({ kind: z.literal('systemd'), name: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/) }).strict(),
  z.object({ kind: z.literal('file'), path: absolute }).strict(),
  z.object({ kind: z.literal('command'), path: absolute }).strict(),
  z.object({ kind: z.literal('sops'), path: absolute, key: name }).strict(),
]);
export type SecretReference = z.infer<typeof SecretReferenceSchema>;
export class SecretUnavailableError extends Error {
  readonly code = 'SECRET_UNAVAILABLE';
  constructor() { super('Secret source is missing, unsafe, revoked or invalid'); }
}
const MAX_BYTES = 16384;
/** systemd can grant the service UID read access via ACLs on root-owned credentials. */
function managerCredentialDirectory(directory: string): boolean {
  if (!/^\/run\/credentials\/[A-Za-z0-9@_.:-]+\.service$/.test(directory) ||
      directory !== process.env.CREDENTIALS_DIRECTORY) return false;
  const stat = lstatSync(assertSafeStatePath(directory));
  return stat.isDirectory() && stat.uid === 0 && [0o500, 0o550].includes(stat.mode & 0o7777);
}
function descriptor(path: string, executable = false): number {
  const absolutePath = assertSafeStatePath(path);
  const fd = openSync(absolutePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const stat = fstatSync(fd);
  const modes = executable ? [0o500, 0o700] : [0o400, 0o600];
  const mode = stat.mode & 0o7777;
  const owned = stat.uid === process.getuid?.() && modes.includes(mode);
  const managed = !owned && !executable && stat.uid === 0 && [0o400, 0o440].includes(mode) &&
    managerCredentialDirectory(dirname(absolutePath));
  if (!stat.isFile() || stat.nlink !== 1 || (!owned && !managed)) {
    closeSync(fd); throw new SecretUnavailableError();
  }
  return fd;
}
export function readPrivateText(path: string, maxBytes = MAX_BYTES): string {
  let fd: number | undefined;
  try {
    fd = descriptor(path);
    if (fstatSync(fd).size > maxBytes) throw new SecretUnavailableError();
    const bytes = Buffer.alloc(maxBytes + 1); let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > maxBytes) throw new SecretUnavailableError();
    return bytes.subarray(0, length).toString('utf8');
  } catch { throw new SecretUnavailableError(); }
  finally { if (fd !== undefined) closeSync(fd); }
}
export function readSecretReference(path: string): SecretReference {
  try { return SecretReferenceSchema.parse(JSON.parse(readPrivateText(path))); }
  catch { throw new SecretUnavailableError(); }
}
function checked(reference: SecretReference): SecretReference {
  const result = SecretReferenceSchema.safeParse(reference);
  if (!result.success) throw new SecretUnavailableError();
  return result.data;
}
function output(value: string | undefined): string {
  const text = value?.replace(/\r?\n$/, '');
  if (!text || Buffer.byteLength(text) > MAX_BYTES || /[\r\n\0]/.test(text)) throw new SecretUnavailableError();
  return text;
}
function systemdCredential(name: string, env: NodeJS.ProcessEnv): string {
  const directory = env.CREDENTIALS_DIRECTORY;
  if (!directory || !isAbsolute(directory)) throw new SecretUnavailableError();
  const root = assertSafeStatePath(directory);
  const stat = lstatSync(root);
  const mode = stat.mode & 0o7777;
  const owned = stat.uid === process.getuid?.() && [0o500, 0o700].includes(mode);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (!owned && !managerCredentialDirectory(root))) {
    throw new SecretUnavailableError();
  }
  // systemd credentials are made available in a private, per-unit directory.
  // The name schema prevents traversal; descriptor() verifies owner, mode and inode.
  return readPrivateText(join(root, name));
}
function invocation(reference: Extract<SecretReference, { kind: 'command' | 'sops' }>, env: NodeJS.ProcessEnv) {
  const fd = descriptor(reference.path, reference.kind === 'command'); closeSync(fd);
  // Keep unrelated mailbox tokens, API keys and Node injection flags out of children.
  const child: NodeJS.ProcessEnv = { PATH: env.PATH ?? '/usr/bin:/bin' };
  for (const key of ['HOME', 'SOPS_AGE_KEY_FILE', 'GOOGLE_APPLICATION_CREDENTIALS', 'AWS_PROFILE', 'AWS_REGION']) {
    if (env[key]) child[key] = env[key];
  }
  for (const key of ['SOPS_AGE_KEY_FILE', 'GOOGLE_APPLICATION_CREDENTIALS']) {
    if (child[key]) { const secretFd = descriptor(child[key]); closeSync(secretFd); }
  }
  const format = reference.path.endsWith('.env') ? 'dotenv' : reference.path.endsWith('.json') ? 'json' : 'yaml';
  return { file: reference.kind === 'command' ? reference.path : 'sops',
    args: reference.kind === 'command' ? [] : ['--decrypt', '--input-type', format, '--extract', JSON.stringify([reference.key]), reference.path],
    options: { encoding: 'utf8' as const, timeout: 15000, killSignal: 'SIGKILL' as const, maxBuffer: 65536, env: child, windowsHide: true },
  };
}
/** Commands take no arguments: put non-secret setup in the private executable. */
export function resolveSecretSync(reference: SecretReference, env: NodeJS.ProcessEnv = process.env): string {
  try {
    const ref = checked(reference);
    if (ref.kind === 'env') return output(env[ref.name]);
    if (ref.kind === 'systemd') return output(systemdCredential(ref.name, env));
    if (ref.kind === 'file') return output(readPrivateText(ref.path));
    const call = invocation(ref, env);
    return output(execFileSync(call.file, call.args, { ...call.options, stdio: ['ignore', 'pipe', 'pipe'] }));
  } catch { throw new SecretUnavailableError(); }
}
export async function resolveSecret(reference: SecretReference, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  try {
    const ref = checked(reference);
    if (ref.kind === 'env') return output(env[ref.name]);
    if (ref.kind === 'systemd') return output(systemdCredential(ref.name, env));
    if (ref.kind === 'file') return output(readPrivateText(ref.path));
    const call = invocation(ref, env);
    return output(await new Promise<string>((resolve, reject) => {
      const child = execFile(call.file, call.args, call.options, (error, stdout) => {
        if (error) reject(new SecretUnavailableError()); else resolve(stdout);
      });
      child.stdin?.end();
    }));
  } catch { throw new SecretUnavailableError(); }
}
