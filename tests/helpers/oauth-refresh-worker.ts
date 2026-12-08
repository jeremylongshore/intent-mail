/** Separate-process refresh contender; synthetic transport, isolated temp DB only. */
import { resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
if (!resolve(process.env.INTENTMAIL_DB_PATH ?? '').startsWith(resolve(tmpdir()) + sep)) throw new Error('Fixture database required');
const { initDatabase, getDatabase, closeDatabase } = await import('../../src/storage/database.js');
const { refreshAccountTokens } = await import('../../src/connectors/oauth-refresh.js');
await initDatabase();
const barrier = process.argv[3];
if (barrier) {
  if (!resolve(barrier).startsWith(resolve(tmpdir()) + sep)) throw new Error('Fixture barrier required');
  const db = getDatabase(); const prepare = db.prepare.bind(db); let first = true;
  db.prepare = ((sql: string) => {
    if (first && sql === 'SELECT token_revision FROM accounts WHERE id=?') {
      first = false; process.send?.({ kind: 'snapshot-gap' });
      const deadline = Date.now() + 10000; const wait = new Int32Array(new SharedArrayBuffer(4));
      while (!existsSync(barrier) && Date.now() < deadline) Atomics.wait(wait, 0, 0, 10);
      if (!existsSync(barrier)) throw new Error('Fixture barrier timeout');
    }
    return prepare(sql);
  }) as typeof db.prepare;
}
globalThis.fetch = async () => {
  process.send?.({ kind: 'request' });
  await new Promise(resolve => setTimeout(resolve, 300));
  return Response.json({ access_token: 'synthetic-cross-process-access', refresh_token: 'synthetic-cross-process-refresh', expires_in: 3600, scope: 'Mail.Read User.Read' });
};
process.once('message', async () => {
  try {
    const value = await refreshAccountTokens(Number(process.argv[2]));
    process.send?.({ kind: 'done', success: value.accessToken === 'synthetic-cross-process-access' });
  } catch { process.send?.({ kind: 'done', success: false }); process.exitCode = 1; }
  finally { closeDatabase(); process.disconnect?.(); }
});
process.send?.({ kind: 'ready' });
