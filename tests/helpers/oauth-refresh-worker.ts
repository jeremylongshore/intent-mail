/** Separate-process refresh contender; synthetic transport, isolated temp DB only. */
import { resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
if (!resolve(process.env.INTENTMAIL_DB_PATH ?? '').startsWith(resolve(tmpdir()) + sep)) throw new Error('Fixture database required');
const { initDatabase, closeDatabase } = await import('../../src/storage/database.js');
const { refreshAccountTokens } = await import('../../src/connectors/oauth-refresh.js');
await initDatabase();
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
