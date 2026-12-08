/** Real CLI entry point with synthetic provider exchange; never use live state. */
import { resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
if (!resolve(process.env.INTENTMAIL_DB_PATH ?? '').startsWith(resolve(tmpdir()) + sep)) throw new Error('Fixture database required');
const { GmailOAuth } = await import('../../src/connectors/gmail/oauth.js');
const { GmailClient } = await import('../../src/connectors/gmail/client.js');
GmailOAuth.prototype.getTokensFromCode = async (code, verifier) => {
  if (code !== 'SYNTHETIC_CLI_CODE_CANARY' || !/^[A-Za-z0-9_-]{43}$/.test(verifier)) throw new Error('Invalid synthetic exchange');
  return { accessToken: 'SYNTHETIC_CLI_ACCESS_CANARY', refreshToken: 'SYNTHETIC_CLI_REFRESH_CANARY',
    expiresAt: new Date(Date.now() + 3600000).toISOString(), grantedScopes: ['https://www.googleapis.com/auth/gmail.readonly'] };
};
GmailClient.prototype.getUserProfile = async () => ({ emailAddress: 'cli-consent@example.invalid', messagesTotal: 0 });
globalThis.fetch = async () => { throw new Error('Unexpected fixture network'); };
await import('../../src/cli/index.js');
