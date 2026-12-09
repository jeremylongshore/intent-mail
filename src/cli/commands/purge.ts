import { initDatabase, closeDatabase } from '../../storage/database.js';
import { runMigrations } from '../../storage/migrations.js';
import { withAccessToken, withAccount } from '../../security/access.js';
import { readAccessTokenFile } from '../../security/credential-file.js';
import { previewArchivePurge, beginArchivePurge, resumeArchivePurge, readArchivePurge, listArchivePurges } from '../../storage/services/archive-purge.js';

export async function purge(accountId: number, operation: 'preview' | 'commit' | 'resume' | 'status' | 'list', options: {
  emails?: string; sources?: string; planId?: string; fingerprint?: string; limit?: string;
  afterId?: string; state?: 'preview' | 'purging' | 'complete';
}): Promise<void> {
  if (!Number.isSafeInteger(accountId) || accountId < 1) throw new Error('Positive account ID required');
  const token = readAccessTokenFile(); await initDatabase();
  try {
    runMigrations();
    await withAccessToken(token, () => withAccount(accountId, async () => {
      const ids = (value?: string) => value === undefined ? [] : value.split(',').map(Number);
      let result;
      if (operation === 'preview') result = previewArchivePurge(accountId, { emailIds: ids(options.emails), sourceIds: ids(options.sources) });
      else if (operation === 'list') result = listArchivePurges(accountId, { afterId: options.afterId, state: options.state, limit: Number(options.limit ?? '20') });
      else {
        if (!options.planId) throw new Error('Plan ID required');
        if (operation === 'status') result = readArchivePurge(accountId, options.planId);
        else {
          if (operation === 'commit') {
            if (!options.fingerprint) throw new Error('Preview fingerprint required');
            await beginArchivePurge(accountId, options.planId, options.fingerprint);
          }
          result = await resumeArchivePurge(accountId, options.planId, Number(options.limit ?? '100'));
        }
      }
      console.log(JSON.stringify(result));
    }));
  } finally { closeDatabase(); }
}
