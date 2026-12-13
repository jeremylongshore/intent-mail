import { ImapFlow } from 'imapflow';
import { ImapConfigurationError, resolveImapSecret, validateImapConfig, type ImapConfig } from './imap-config.js';
import { AccessDeniedError, hasAccessContext, requireAccess, requireAccount } from '../security/access.js';
import { SecretUnavailableError } from '../security/secret-source.js';

export class ImapConnectionError extends Error {
  constructor(readonly code: 'IMAP_AUTH_REQUIRED' | 'IMAP_TLS_TRUST_FAILED' | 'IMAP_HOST_UNAVAILABLE' | 'IMAP_CONNECTION_FAILED') {
    super('IMAP connection failed; check configuration, credentials and TLS trust');
  }
}

function diagnosticCode(error: unknown): ImapConnectionError['code'] {
  const seen = new Set<unknown>(); let current: unknown = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const value = current as { code?: unknown; authenticationFailed?: unknown; cause?: unknown };
    if (value.authenticationFailed === true) return 'IMAP_AUTH_REQUIRED';
    if (typeof value.code === 'string') {
      if (['CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
        'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_TLS_CERT_SIGNATURE_ALGORITHM_UNSUPPORTED']
        .includes(value.code) || value.code.startsWith('ERR_TLS_')) return 'IMAP_TLS_TRUST_FAILED';
      if (['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH'].includes(value.code)) {
        return 'IMAP_HOST_UNAVAILABLE';
      }
    }
    current = value.cause;
  }
  return 'IMAP_CONNECTION_FAILED';
}

export function asImapConnectionError(error: unknown): ImapConnectionError {
  return error instanceof ImapConnectionError ? error : new ImapConnectionError(diagnosticCode(error));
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
    throw asImapConnectionError(error);
  } finally {
    signal?.removeEventListener('abort', abort);
    if (client?.options.auth && 'pass' in client.options.auth) client.options.auth.pass = undefined;
  }
}
