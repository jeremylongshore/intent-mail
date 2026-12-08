/** Linux isolation for native SQL. Missing prerequisites never fall back in process. */
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, realpathSync, readdirSync } from 'node:fs';
import { dirname, basename, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
export class AnalyticsIsolationError extends Error {
  readonly code = 'ANALYTICS_ISOLATION_UNAVAILABLE';
  constructor() { super('Analytics isolation unavailable; Linux bubblewrap and user namespaces are required'); }
}
export const workerPath = fileURLToPath(new URL('../../dist/analytics/isolated-worker.js', import.meta.url));

/** Internal runner; worker/code paths are trusted application inputs, never tool arguments. */
export function runAnalyticsSandbox(input: string, script = workerPath, deadlineMs = 12000): Promise<string> {
  if (process.platform !== 'linux' || !existsSync('/usr/bin/bwrap') || !existsSync('/usr/bin/prlimit')) return Promise.reject(new AnalyticsIsolationError());
  if (Buffer.byteLength(input) > 64 * 1024 * 1024) return Promise.reject(new Error('Analytics snapshot budget exceeded'));
  let args: string[];
  try {
    args = ['--unshare-all', '--die-with-parent', '--cap-drop', 'ALL', '--clearenv',
      '--setenv', 'PATH', '/usr/bin', '--setenv', 'HOME', '/nonexistent', '--setenv', 'TZ', 'UTC',
      '--proc', '/proc', '--dev', '/dev', '--size', '16777216', '--tmpfs', '/tmp', '--dir', '/app', '--chdir', '/app'];
    args.push('--ro-bind', realpathSync(process.execPath), '/usr/bin/node',
      '--ro-bind', '/usr/bin/prlimit', '/usr/bin/prlimit', '--ro-bind', realpathSync(script), `/app/${basename(script)}`);
    const schema = join(dirname(workerPath), 'schema.js');
    args.push('--ro-bind', realpathSync(schema), `/app/${basename(schema)}`);
    args.push('--ro-bind', realpathSync(join(dirname(workerPath), 'worker-engine.js')), '/app/worker-engine.js');
    let nativeBinary = '';
    for (const pkg of ['node-api', 'node-bindings', `node-bindings-linux-${process.arch}`]) {
      const root = dirname(require.resolve(`@duckdb/${pkg}/package.json`));
      // Mount runtime files only, not arbitrary files an operator might place
      // alongside a package (nor entire system library directories).
      const files = pkg === 'node-api' ? ['package.json', ...readdirSync(join(root, 'lib'), { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.js')).map(f => `lib/${f}`)]
        : pkg === 'node-bindings' ? ['package.json', 'duckdb.js'] : ['package.json', 'duckdb.node', 'libduckdb.so'];
      for (const file of files) args.push('--ro-bind', realpathSync(join(root, file)), `/app/node_modules/@duckdb/${pkg}/${file}`);
      if (pkg.startsWith('node-bindings-linux-')) nativeBinary = join(root, 'duckdb.node');
    }
    const libraries = new Set<string>();
    for (const binary of [process.execPath, '/usr/bin/prlimit', nativeBinary]) {
      const output = execFileSync('/usr/bin/ldd', ['--', binary], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
        timeout: 5000, maxBuffer: 32768, stdio: ['ignore', 'pipe', 'pipe'] });
      if (output.includes('not found')) throw new AnalyticsIsolationError();
      for (const match of output.matchAll(/(\/[^\n]+?)\s+\(0x[0-9a-f]+\)/g)) libraries.add(match[1]);
    }
    for (const library of libraries) args.push('--ro-bind', realpathSync(library), library);
    args.push('--remount-ro', '/dev', '--remount-ro', '/', '/usr/bin/prlimit', '--as=2147483648', '--cpu=10', '--nofile=64', '--nproc=64', '--core=0', '--fsize=8388608',
      '--', '/usr/bin/node', '--max-old-space-size=128', `/app/${basename(script)}`);
  } catch { return Promise.reject(new AnalyticsIsolationError()); }
  return new Promise((resolve, reject) => {
    // Start the OUTER supervisor in its own session/process group. Let the
    // namespace init inherit that group: bwrap --new-session would move it to
    // another group and make early supervisor cancellation leak descendants.
    const child = spawn('/usr/bin/bwrap', args, { detached: true, env: {}, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = []; let bytes = 0; let failure: Error | undefined;
    const cancel = (error: Error): void => {
      failure ??= error;
      // Killing the namespace init also kills descendants that created their
      // own process groups. Do not rely on bubblewrap's startup PDEATHSIG race.
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (cause) { if ((cause as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL'); }
      }
    };
    const timer = setTimeout(() => cancel(new Error('Analytics query timed out')), deadlineMs);
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 2 * 1024 * 1024) { cancel(new Error('Analytics result budget exceeded')); }
      else chunks.push(chunk);
    });
    child.stderr.resume(); // Drain without retaining OS/native errors or query text.
    child.stdin.on('error', () => { /* Early child exit is handled at close. */ });
    child.on('error', () => { failure = new AnalyticsIsolationError(); });
    child.on('close', code => {
      clearTimeout(timer);
      if (failure) { reject(failure); return; }
      const result = Buffer.concat(chunks).toString('utf8');
      if (code === 0) { resolve(result); return; }
      let errorCode: unknown;
      try { errorCode = JSON.parse(result).error; } catch { /* Missing worker response = isolation/startup failure. */ }
      const messages: Record<string, string> = { OUTPUT: 'Analytics result budget exceeded', MEMORY: 'Analytics out of memory',
        TIMEOUT: 'Analytics query timed out', QUERY: 'Analytics query rejected: operation not allowed' };
      reject(typeof errorCode === 'string' && messages[errorCode] ? new Error(messages[errorCode]) : new AnalyticsIsolationError());
    });
    child.stdin.end(input);
  });
}
