# Provider action receipts and compensation

Status: **In development**. Provider action receipts record local attempts and provider acknowledgements; they do not prove mailbox state beyond the provider response and subsequent local reconciliation.

## Receipt lifecycle

Each flag, read-state, move, archive, or unsubscribe action writes a receipt before contacting Gmail or Graph. The states distinguish an interrupted attempt (`started`), provider acceptance (`provider_succeeded`), local completion (`complete`), provider refusal (`failed`), local reconciliation conflict (`local_sync_failed`), and an unsuccessful compensation (`compensation_failed`). Receipts contain local message/account IDs, operation, safe error codes, timestamps and before/after flags and labels. They never store message content, credentials, provider IDs, or raw provider errors.

The receipt listing tool is scoped to an authorized local message. Batch actions run sequentially and return one result and receipt ID per message; a failure for one item does not hide successful or failed outcomes for other authorized items. Dry-run previews read current local state only and do not create receipts or make provider calls.

## Compensation and deletion boundary

`mail_rollback` can compensate completed flag/read changes for Gmail and Outlook, and Gmail label/move/archive changes when the recorded before/after labels make the inverse explicit. It checks that local state still matches the recorded post-action state before making a provider request. Every compensation creates its own receipt, including stale-state and provider-refusal outcomes.

Outlook moves and archive operations cannot be reliably reversed from this archive because the message's prior folder is not preserved as action state; those attempts fail closed and record `compensation_failed`. Provider deletion is not implemented by local archive purge. A local purge removes selected local archive data only; it does not claim that the provider message was deleted.

## Validation boundary

Synthetic qualification covers provider refusal with secret redaction, partial batch success, stale local edits, read-only denial, no-write dry-run, successful Gmail compensation, failed compensation, and receipt privacy. It does not claim atomicity across a remote provider and local SQLite, idempotent recovery after every network ambiguity, or reversibility for provider moves whose original folder is unknown. Operators should inspect each per-message receipt before retrying an interrupted or ambiguous write.
