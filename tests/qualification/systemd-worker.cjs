// CI-only detached worker used to observe the installed collector's cgroup across stops.
if (process.argv.includes('--watch')) {
  const fs = require('node:fs');
  const assert = require('node:assert/strict');
  const { spawn } = require('node:child_process');
  assert.deepEqual(fs.readdirSync(process.env.CREDENTIALS_DIRECTORY).sort(),
    ['access-token', 'imap-password', 'master-key']);
  assert.throws(() => fs.accessSync('/etc/intentmail/credentials/account-1.token'), { code: 'EACCES' });
  const worker = spawn('/usr/bin/sleep', ['600'], { detached: true, stdio: 'ignore' });
  worker.unref();
  fs.writeFileSync('/var/lib/intentmail/qualification-worker.pid', String(worker.pid));
}
