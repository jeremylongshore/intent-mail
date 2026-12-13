/** Diagnostics are an allowlist, never a regex scrub of arbitrary provider data. */
import { ZodError } from 'zod';
import { AccessDeniedError } from './access.js';
const messages: Readonly<Record<string, string>> = Object.freeze({
  ACCESS_DENIED: 'Access denied',
  ACCOUNT_UNAVAILABLE: 'Account is unavailable',
  HEALTH_SCHEMA_REQUIRED: 'Health reporting requires the current archive schema; doctor never runs migrations',
  OAUTH_REAUTHORIZE_REQUIRED: 'Account consent needs renewal; run auth connect for this account',
  OAUTH_REFRESH_BUSY: 'Account token refresh is busy; retry shortly',
  OAUTH_CONSENT_DENIED: 'Account consent does not permit this operation',
  OAUTH_SESSION_INVALID: 'Authorization session is invalid, expired or already used',
  OAUTH_CONFIGURATION: 'OAuth configuration or provider response is invalid',
  DISCLOSURE_DENIED: 'Account disclosure policy denies this destination',
  ARCHIVE_KEY_UNAVAILABLE: 'Archive key is missing, unsafe or incorrect',
  SECRET_UNAVAILABLE: 'Secret source is missing, unsafe, revoked or invalid',
  ACCOUNT_RECONNECT_REQUIRED: 'Renew provider consent or configure the IMAP profile before resuming collection',
  INVALID_QUERY: 'Invalid search query', INVALID_CURSOR: 'Invalid or expired search cursor',
  SEARCH_BUDGET_EXCEEDED: 'Search capacity exceeded',
  CAPABILITY_UNAVAILABLE: 'Provider capability is unavailable',
  ANALYTICS_ISOLATION_UNAVAILABLE: 'Analytics isolation unavailable; Linux bubblewrap and user namespaces are required',
  IMAP_CONFIGURATION_INVALID: 'Invalid IMAP configuration',
  IMAP_PROFILE_INVALID: 'Invalid private IMAP profile; check file permissions and profile fields',
  IMAP_AUTH_REQUIRED: 'IMAP login was rejected; check the username and secret reference',
  IMAP_TLS_TRUST_FAILED: 'IMAP TLS certificate could not be verified; install the correct CA and keep verification enabled',
  IMAP_HOST_UNAVAILABLE: 'IMAP server is unavailable; check the host, port and network path',
  IMAP_CONNECTION_FAILED: 'IMAP connection failed; check configuration, credentials and TLS trust',
  IMAP_SETUP_FOLDER_LIMIT: 'IMAP setup found too many selected folders to estimate safely; narrow the selection',
  IMAP_FOLDER_SELECTION_INVALID: 'An explicitly selected IMAP folder was not returned by the server',
  GMAIL_SYNC_INCOMPLETE: 'Gmail sync stopped without advancing its checkpoint; retry or inspect the provider response',
  GRAPH_REQUEST_FAILED: 'Microsoft Graph request failed; saved sync progress is retained',
  GRAPH_SYNC_INCOMPLETE: 'Outlook sync could not commit a complete page; saved progress is retained',
  GRAPH_CONTINUATION_INVALID: 'Microsoft Graph continuation does not match the expected account collection',
  GRAPH_LEGACY_ID_CONFLICT: 'Stored Outlook message identities conflict; reconcile the existing archive before continuing',
  GRAPH_HISTORICAL_COPY: 'This is a preserved historical copy; provider operations require its canonical email',
  GRAPH_RECOVERY_INVALID: 'Selected Outlook copies cannot be recovered together; inspect their identities and migration state',
  GRAPH_RECOVERY_STALE: 'Outlook recovery evidence changed; preview a new recovery plan',
  CURSOR_CONFLICT: 'Another collector advanced this account; retry from the saved checkpoint',
  SYNC_IN_PROGRESS: 'This account already has an active sync worker',
  SYNC_CAPACITY: 'Sync worker capacity is occupied; retry shortly',
  SYNC_QUEUE_TIMEOUT: 'Sync queue wait exceeded its budget; retry shortly',
  SYNC_DEFERRED: 'Provider throttling defers this account; saved progress is retained',
  SYNC_LEASE_LOST: 'Sync worker ownership expired; retry from the saved checkpoint',
  SYNC_SCOPE_UNAVAILABLE: 'Account is unavailable for sync',
  SYNC_ITEM_QUARANTINED: 'A failed message needs explicit retry; inspect sync failures for this account',
  HTTP_RETRY_DEFERRED: 'Provider retry exceeds the current worker budget; saved progress is retained',
  UNSAFE_STATE_PATH: 'Private storage path, ownership, permissions or symlink is unsafe',
  BLOB_TOO_LARGE: 'Archive object exceeds the byte limit',
  BLOB_TRUNCATED: 'Archive source ended with an unexpected byte count',
  BLOB_INVALID: 'Archive bytes or reference are invalid',
  BLOB_UNAVAILABLE: 'Preserved bytes are unavailable',
  BLOB_CORRUPT: 'Preserved bytes failed size or hash verification',
  ARCHIVE_LOCK_UNAVAILABLE: 'Archive operation is busy or filesystem locking is unavailable; retry shortly',
  ARCHIVE_PURGE_PENDING: 'Resume pending archive purge before using analytics',
  ARCHIVE_SOURCE_PURGED: 'This source was explicitly purged from the local archive',
  ARCHIVE_CHANGED: 'Archive changed while computing the result; retry',
  PURGE_PREVIEW_REQUIRED: 'Create and explicitly confirm an archive purge preview',
  PURGE_EMPTY_SELECTION: 'Select local email IDs or unbound source IDs to preview',
  PURGE_DUPLICATE_SELECTION: 'Purge selection contains duplicate IDs',
  PURGE_INVALID_ID: 'Purge IDs must be positive safe integers',
  PURGE_INVALID_REQUEST: 'Provide a plan ID and the exact preview fingerprint for commit; a confirmed selection cannot be changed',
  PURGE_PROVIDER_UNSUPPORTED: 'Provider deletion is unsupported; no local changes were made',
  PURGE_SELECTION_TOO_LARGE: 'Purge selection exceeds the bounded preview budget; select fewer messages or sources',
  PURGE_SELECT_BOUND_EMAIL: 'Select the email owning this source to preview all related archive data',
  PURGE_SELECT_RELATED_EMAILS: 'Related source versions belong to other local emails; include those emails explicitly',
  PURGE_SELECT_HISTORICAL_COPIES: 'Include all historical copies before purging their canonical email',
  PURGE_CONFIRMATION_MISMATCH: 'Confirmation does not match the purge preview fingerprint',
  PURGE_PREVIEW_EXPIRED: 'Purge preview expired; create a new preview',
  PURGE_PREVIEW_STALE: 'Selected archive data changed; create a new purge preview',
  PURGE_NOT_CONFIRMED: 'Confirm the preview before resuming cleanup',
  PURGE_UNMANAGED_PATH: 'Purge cannot remove an unmanaged file path',
  PURGE_DURABILITY_REQUIRED: 'Purge requires SQLite FULL synchronous durability before deleting files',
  GROUP_INVALID: 'Invalid grouping request',
  GROUP_LIMIT: 'Grouping exceeds the bounded graph limit; narrow the selected accounts',
  GROUP_NOT_FOUND: 'Message group is unavailable',
  GROUP_INDEX_INCOMPLETE: 'Grouping index is incomplete; run archive rebuild-groups for each selected account until remaining is zero',
  GROUP_REVISION_CONFLICT: 'Grouping state changed; read the current state and retry',
  MOVE_DESTINATION_REQUIRED: 'move requires a destination',
  ACTION_FAILED: 'Provider action failed; inspect the content-free action receipt',
  ACTION_STALE_STATE: 'Message state changed while the provider action was running; inspect the content-free action receipt before retrying',
  LOCAL_STATE_CONFLICT: 'Provider action succeeded but the local archive changed; inspect the content-free action receipt before retrying',
  INVALID_EXPORT_PATH: 'Invalid output directory',
  ADD_LABEL_REQUIRED: 'ADD_LABEL action requires a label name',
  AUDIT_ENTRY_NOT_FOUND: 'Audit log entry not found',
});
export function diagnosticError(code: string): Error {
  return Object.assign(new Error(Object.hasOwn(messages, code) ? messages[code] : 'Operation failed'),
    { code: Object.hasOwn(messages, code) ? code : 'OPERATION_FAILED' });
}
export function safeDiagnostic(error: unknown): string {
  if (error instanceof ZodError) return 'Invalid request';
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : '';
  return Object.hasOwn(messages, code) ? messages[code] : 'Operation failed';
}
export function safePublicError(error: unknown): Error {
  if (error instanceof AccessDeniedError) return error;
  if (error instanceof ZodError) return new ZodError([{ code: 'custom', path: [], message: 'Invalid request' }]);
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : '';
  return Object.assign(new Error(safeDiagnostic(error)), { code: Object.hasOwn(messages, code) ? code : 'OPERATION_FAILED' });
}
