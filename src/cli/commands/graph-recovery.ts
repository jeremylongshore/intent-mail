import { initDatabase, closeDatabase } from '../../storage/database.js';
import { runMigrations } from '../../storage/migrations.js';
import { withAccessToken } from '../../security/access.js';
import { readAccessTokenFile } from '../../security/credential-file.js';
import { mailGraphRecoveryTool } from '../../mcp/tools/mail-graph-recovery.js';

export async function graphRecovery(accountId: number, emailIds: number[], canonicalEmailId: number, expectedPlanHash?: string): Promise<void> {
  await run({ accountId, emailIds, canonicalEmailId, expectedPlanHash });
}
export async function graphRecoveryLog(accountId: number, inspectPlanHash: string): Promise<void> {
  await run({ accountId, inspectPlanHash });
}
async function run(args: unknown): Promise<void> {
  const token = readAccessTokenFile(); await initDatabase();
  try {
    runMigrations();
    const result = await withAccessToken(token, () => mailGraphRecoveryTool.handler(args));
    console.log(result.content[0].text);
  } finally { closeDatabase(); }
}
