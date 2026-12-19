// CI-only detached worker used to observe the installed collector's cgroup across stops.
if (process.argv.includes('runtime-check')) {
  const fs = require('node:fs');
  const path = require('node:path');
  const directory = process.env.CREDENTIALS_DIRECTORY;
  for (const location of [directory, ...fs.readdirSync(directory).map(name => path.join(directory, name))]) {
    const stat = fs.lstatSync(location);
    console.error('Synthetic credential metadata', path.basename(location), {
      uid: stat.uid, serviceUid: process.getuid(), mode: (stat.mode & 0o7777).toString(8), links: stat.nlink,
    });
  }
}
if (process.argv.includes('--watch')) {
  const fs = require('node:fs');
  const assert = require('node:assert/strict');
  const { spawn } = require('node:child_process');
  assert.deepEqual(fs.readdirSync(process.env.CREDENTIALS_DIRECTORY).sort(),
    ['access-token', 'imap-password', 'master-key']);
  assert.throws(() => fs.accessSync('/etc/intentmail/credentials/account-1.token'), { code: 'EACCES' });
  const worker = spawn('/usr/bin/sleep', ['600'], { detached: true, stdio: 'ignore' });
  worker.unref();
  const pidFile = '/var/lib/intentmail/qualification-worker.pid';
  fs.writeFileSync(pidFile + '.tmp', String(worker.pid));
  fs.renameSync(pidFile + '.tmp', pidFile);
}
