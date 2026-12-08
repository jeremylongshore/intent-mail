# Account backends and folder synchronization state

Schema version 7 extends the v0.5.1 archive without editing migration versions 1–6.
The provider names `gmail`, `outlook` and `imap` describe the account preset;
`backend` selects `gmail-api`, `microsoft-graph` or `imap`. Existing accounts keep
their IDs, mail, encrypted token bytes, timestamps and legacy cursor fields.
IMAP accounts can be registered without OAuth tokens. Their credentials belong
in the separate secret-reference configuration, not fake access/refresh tokens.

`mail_list_accounts` includes the backend and its implemented capabilities.
Capabilities describe adapter operations, **not permission to use them**. Scope,
consent and per-client authorization remain separate. Unsupported API operations
raise `CAPABILITY_UNAVAILABLE` before secret decryption, refresh or network setup.
The OAuth provider-client factory still excludes generic IMAP: its factory
capability list remains empty pending shared-surface integration. Generic IMAP
has a separate [read-only UID collector](278-DR-GUID-incremental-imap-archive.md)
used by the IMAP CLI and `mail_sync`; registration alone does not run it.

## Durable page boundary

Folder IDs are scoped to an account. A folder rename changes its display name,
not the opaque provider ID. `sync_cursors` stores a typed IMAP UID, Gmail history,
or Graph continuation/delta cursor with a monotonically incremented local
revision. Legacy account-level cursors are preserved; migration does not invent
folder coverage or copy a single Graph cursor into every folder.

Fetch a bounded provider page before opening a database transaction. Apply its
message and source-membership writes synchronously with `commitFolderPage`:

```ts
const previous = getFolderCursor(accountId, folderId);
const page = await fetchPage(previous?.cursor);
commitFolderPage(accountId, folderId, previous?.revision ?? 0, page.nextCursor, () => {
  // Synchronous upserts/deletions permitted by the archive retention policy.
  applyMessageRows(page.messages);
  for (const source of page.sources) upsertMessageSource(source);
});
```

Data and cursor advancement share one immediate SQLite transaction. Exceptions
roll back both. A stale revision raises `CURSOR_CONFLICT` before applying the
page; read current state and refetch rather than forcing an obsolete cursor.
Async callbacks and nested page transactions are rejected. Changing a folder's
selection or deactivating its account prevents subsequent page commits.

`message_sources` separates provider membership from logical messages using
`(account_id, folder_id, epoch, remote_id)`. IMAP requires UIDVALIDITY as the epoch
and UID as the remote ID, so a UID reset cannot collide with an earlier source.
Composite foreign keys reject source links to another account's messages.
Grouping duplicates and retention decisions must preserve these source records.
Provider adapters still require their own coverage, expiry and replay qualification;
adding storage primitives does not establish complete mailbox synchronization.

## Migration verification

The account table rebuild uses a transaction, preserves indexes/views/triggers
and the account ID allocation high-water mark, and checks foreign-key integrity
before commit. Foreign-key enforcement is temporarily disabled outside that
transaction and restored afterward, following [SQLite's documented rebuild
procedure](https://sqlite.org/lang_altertable.html#making_other_kinds_of_table_schema_changes).
An outer transaction, historical checksum mismatch, conflicting schema object
or broken reference fails rather than silently dropping data.

The frozen `src/storage/fixtures/v0.5.1-schema.sql` fixture includes the original
six migration checksums and contains no private mail. Tests populate synthetic
accounts, ciphertext, mail, attachments and rules, then verify preservation,
retry after rollback, source isolation, page failure and connection restart.
Migration transaction safety does not replace a separately verified backup and
upgrade rollback procedure.
