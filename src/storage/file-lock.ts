/** A kernel lock is retained by our descriptor, including after the flock child exits. */
import { constants, openSync, closeSync, fstatSync, lstatSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { preparePrivateFile } from './private-state.js';

export class ArchiveLockError extends Error {
  readonly code = 'ARCHIVE_LOCK_UNAVAILABLE';
  constructor() { super('Archive operation is busy or filesystem locking is unavailable'); }
}

/** Never unlink the lock file: replacement would create two independent locks. */
export async function acquireArchiveFileLock(path: string, waitSeconds = 15): Promise<() => void> {
  if (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > 30) throw new RangeError('Invalid lock wait');
  preparePrivateFile(path);
  const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd); const named = lstatSync(path);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600 ||
      named.ino !== stat.ino || named.dev !== stat.dev) throw new ArchiveLockError();
    await new Promise<void>((resolve, reject) => {
      // FD 3 shares the parent's open-file description. The parent's descriptor
      // owns the lock after successful acquisition, not a long-lived broker PID.
      const child = spawn('/usr/bin/flock', ['--exclusive', '--timeout', String(waitSeconds), '3'], {
        env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'ignore', 'ignore', fd],
      });
      const timer = setTimeout(() => child.kill('SIGKILL'), (waitSeconds + 2) * 1000);
      child.once('error', () => { clearTimeout(timer); reject(new ArchiveLockError()); });
      child.once('close', code => { clearTimeout(timer); if (code === 0) resolve(); else reject(new ArchiveLockError()); });
    });
    let released = false;
    return () => { if (!released) { released = true; closeSync(fd); } };
  } catch (error) { closeSync(fd); throw error; }
}
