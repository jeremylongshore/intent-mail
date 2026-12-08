/** Disclosure grants are administered by the local archive owner, never by tools. */
import { constants, openSync, fstatSync, readSync, closeSync } from 'node:fs';
import { initDatabase, closeDatabase, getDatabase } from '../../storage/database.js';
import { runMigrations } from '../../storage/migrations.js';
import { readContentPolicy, writeContentPolicy } from '../../security/content-policy.js';
import { AccessDeniedError, hasAccessContext } from '../../security/access.js';

export async function manageContentPolicy(account: string, file?: string): Promise<void> {
  if (hasAccessContext()) throw new AccessDeniedError();
  if (!/^[1-9]\d*$/.test(account) || !Number.isSafeInteger(Number(account))) throw new Error('Invalid account ID');
  let input: unknown;
  if (file) {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) throw new Error('Policy must be a regular JSON file');
      const data = Buffer.alloc(65_537); let length = 0;
      while (length < data.length) {
        const count = readSync(fd, data, length, data.length - length, null);
        if (!count) break;
        length += count;
      }
      if (length > 65_536) throw new Error('Policy file exceeds size limit');
      input = JSON.parse(data.subarray(0, length).toString('utf8'));
    } finally { closeSync(fd); }
  }
  await initDatabase();
  try {
    runMigrations();
    if (!getDatabase().prepare('SELECT 1 FROM accounts WHERE id=? AND is_active=1').get(Number(account))) throw new Error('Account is unavailable');
    const policy = file ? writeContentPolicy(Number(account), input) : readContentPolicy(Number(account));
    console.log(JSON.stringify({ accountId: Number(account), policy }));
  } finally { closeDatabase(); }
}
