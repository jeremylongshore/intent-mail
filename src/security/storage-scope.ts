/**
 * Account constraints for trusted storage services. Public entry points must
 * establish authentication; internal migrations/collectors can use storage
 * without a request context. SQL fragments contain only validated numeric IDs
 * and compile-time column names, never caller-supplied SQL.
 */
import { getDatabase } from '../storage/database.js';
import { AccessDeniedError, hasAccessContext, requireAccess, requireAccount, visibleAccountIds, type Capability } from './access.js';

type AccountColumn = 'account_id' | 'e.account_id' | 'a.account_id' | 'r.account_id' | 'id' | 'a.id';
export function storageAccountId(accountId?: number): number | undefined {
  return hasAccessContext() ? requireAccount(accountId) : accountId;
}
export function accountScopeSql(column: AccountColumn = 'account_id'): string {
  return hasAccessContext() ? `${column} = ${requireAccount()}` : '1=1';
}
/** Account discovery is the only operation that spans a grant's allowlist. */
export function accountListSql(column: 'id' | 'a.id'): string {
  if (!hasAccessContext()) return '1=1';
  const ids = visibleAccountIds();
  return ids.length ? `(${column} IN (${ids.join(',')}) AND ${column === 'a.id' ? 'a.' : ''}is_active = 1)` : '0=1';
}
export type ResourceKind = 'email' | 'attachment' | 'rule' | 'audit';
const OWNERSHIP = {
  email: 'SELECT account_id FROM emails WHERE id = ?',
  attachment: 'SELECT e.account_id FROM attachments a JOIN emails e ON e.id = a.email_id WHERE a.id = ?',
  rule: 'SELECT account_id FROM rules WHERE id = ?',
  audit: 'SELECT e.account_id FROM audit_log a JOIN emails e ON e.id = a.email_id JOIN rules r ON r.id = a.rule_id AND r.account_id = e.account_id WHERE a.id = ?',
} satisfies Record<ResourceKind, string>;
/** Unknown IDs and forbidden IDs deliberately have the same failure. */
export function resourceAccount(kind: ResourceKind, id: unknown): number {
  requireAccess();
  if (!Number.isSafeInteger(id) || (id as number) < 1) throw new AccessDeniedError();
  const row = getDatabase().prepare(OWNERSHIP[kind]).get(id) as { account_id: number } | undefined;
  if (!row) throw new AccessDeniedError();
  return requireAccount(row.account_id);
}
export function guardResource(kind: ResourceKind, id: number): void {
  if (hasAccessContext()) resourceAccount(kind, id);
}
export function guardAccount(id: number): void {
  if (hasAccessContext()) requireAccount(id);
}
/** Internal storage effects have explicit capabilities too, not just UI tools. */
export function guardStorageCapability(...anyOf: Capability[]): void {
  if (!hasAccessContext()) return;
  const grant = requireAccess();
  if (!anyOf.some(c => grant.capabilities.includes(c))) throw new AccessDeniedError();
}
export function auditSourceSql(): string {
  if (!hasAccessContext()) return 'audit_log';
  const id = requireAccount();
  return `(SELECT audit_log.* FROM audit_log JOIN emails ON emails.id = audit_log.email_id
    JOIN rules ON rules.id = audit_log.rule_id
    WHERE emails.account_id = ${id} AND rules.account_id = ${id})`;
}
