import { issueAccessGrant, withAccessToken, withAccount } from '../../src/security/access.js';
import { previewArchivePurge, beginArchivePurge, resumeArchivePurge, type PurgeSelection } from '../../src/storage/services/archive-purge.js';

/** Exercise the real authorized workflow; fixture transport never receives a provider write. */
export async function purgeFixtureArchive(accountId: number, selection: PurgeSelection) {
  const grant = issueAccessGrant({ label: 'synthetic local purge', accountIds: [accountId], capabilities: ['read', 'purge'] });
  return withAccessToken(grant.token, () => withAccount(accountId, async () => {
    const plan = previewArchivePurge(accountId, selection); await beginArchivePurge(accountId, plan.id, plan.fingerprint);
    for (let turn = 0; turn < 10; turn++) {
      const result = await resumeArchivePurge(accountId, plan.id, 500); if (result.state === 'complete') return result;
    }
    throw new Error('Synthetic purge exceeded its cleanup budget');
  }));
}
