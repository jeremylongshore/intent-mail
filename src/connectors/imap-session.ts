import { ImapFlow } from 'imapflow';
import { ImapConfigurationError, resolveImapSecret, validateImapConfig, type ImapConfig } from './imap-config.js';
import { AccessDeniedError, hasAccessContext, requireAccess, requireAccount } from '../security/access.js';
import { SecretUnavailableError } from '../security/secret-source.js';

export class ImapConnectionError extends Error {
  constructor(readonly code: 'IMAP_AUTH_REQUIRED' | 'IMAP_CONNECTION_FAILED') {
    super('IMAP connection failed; check configuration, credentials and TLS trust');
  }
}

/** Shared TLS connection boundary. Never return provider/secret subprocess error details. */
export async function connectImapSession(input: ImapConfig, signal?: AbortSignal): Promise<ImapFlow> {
  let client: ImapFlow | undefined;
  const abort = () => client?.close();
  try {
    signal?.throwIfAborted();
    const config = validateImapConfig(input);
    const password = await resolveImapSecret(config.password);
    signal?.throwIfAborted();
    client = new ImapFlow({
      host: config.host, port: config.port, secure: config.tls === 'implicit',
      doSTARTTLS: config.tls === 'starttls' ? true : undefined,
      tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2', ca: config.ca },
      auth: { user: config.user, pass: password },
      logger: false, logRaw: false, disableAutoIdle: true,
      connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 30_000,
    });
    client.on('error', () => { client?.close(); });
    signal?.addEventListener('abort', abort, { once: true });
    if (hasAccessContext()) { requireAccess('read'); requireAccount(); }
    await client.connect();
    signal?.throwIfAborted();
    if (!client.secureConnection) throw new Error('TLS required');
    return client;
  } catch (error) {
    client?.close();
    signal?.throwIfAborted();
    if (error instanceof AccessDeniedError || error instanceof SecretUnavailableError || error instanceof ImapConfigurationError) throw error;
    // Provider causes can contain credentials; expose only a redacted diagnostic.
    throw new ImapConnectionError(error instanceof Error && 'authenticationFailed' in error && error.authenticationFailed === true ? 'IMAP_AUTH_REQUIRED' : 'IMAP_CONNECTION_FAILED');
  } finally {
    signal?.removeEventListener('abort', abort);
    if (client?.options.auth && 'pass' in client.options.auth) client.options.auth.pass = undefined;
  }
}
