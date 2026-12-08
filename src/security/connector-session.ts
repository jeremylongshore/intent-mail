/** Captured credential paths are re-read for each callback, never process-global grants. */
import type { EmailConnector } from '../agents/email-connector.js';
import { AccessDeniedError, requireAccess, requireAccount, withAccessToken, withAccount, type Capability } from './access.js';
import { readAccessTokenFile } from './credential-file.js';
import type { ClientAudience } from './content-policy.js';

export class ConnectorSession {
  constructor(readonly accountId: number, private readonly credentialFile: string, private readonly audience?: ClientAudience) {}
  run<T>(capabilities: readonly Capability[], operation: () => T | Promise<T>): Promise<T> {
    return withAccessToken(readAccessTokenFile(this.credentialFile), () => withAccount(this.accountId, async () => {
      requireAccess(...capabilities); requireAccount(this.accountId);
      const result = await operation();
      requireAccess(...capabilities);
      return result;
    }), this.audience);
  }
}
const sessions = new WeakMap<EmailConnector, ConnectorSession>();
/** Trusted factory registration; no remote endpoint can register a connector. */
export function bindConnectorSession(connector: EmailConnector, session: ConnectorSession): void { sessions.set(connector, session); }
export function withConnectorAccess<T>(connector: EmailConnector | undefined, capabilities: readonly Capability[], operation: () => T | Promise<T>): Promise<T> {
  const session = connector && sessions.get(connector);
  if (!session) return Promise.reject(new AccessDeniedError());
  return session.run(capabilities, operation);
}
