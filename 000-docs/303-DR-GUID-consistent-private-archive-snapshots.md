# Consistent private archive snapshots

`intentmail archive snapshot <destination>` creates a private local staging bundle for backup tooling. It writes into a new `0700` directory outside the live archive, then atomically publishes a `state: complete` manifest only after the database, referenced original blobs and cached attachment files are complete. The directory itself is reserved before copying, so an interrupted run may leave an incomplete directory without a completion manifest.

The snapshot operation reserves SQLite's writer lock while it creates the Online Backup API database image and copies every blob referenced by `archive_sources` or `archive_parts`. This prevents a concurrent purge from unlinking a referenced original before it is copied. It verifies each content-addressed blob while reading it, hashes attachment copies and confirms their sizes match the database, and checks SQLite integrity and foreign keys. The manifest records database digest/schema version, content hashes and sizes, and non-content counts for accounts, messages, folders and cursors. It contains no message bodies or source filesystem paths.

A snapshot destination that has no `manifest.json` in `state: complete` is incomplete. A killed process may leave a directory with no manifest or a manifest marked `staged`; do not upload or restore it. Remove such a directory only after confirming it is not the active backup target. The complete directory is only a local staging artifact; it is **not encrypted**. Encrypt it before it leaves the machine, keep the decryption key in a separate recovery location, and verify the exact manifest paths in both the local and offsite repositories. Do not count an unrelated backup job as proof that this archive was included. Offsite destination, key escrow, retention and immutable-storage settings must be explicitly configured and restore-tested before claiming backup coverage.

The current implementation includes the SQLite database, FTS state, original archive blobs and files referenced by attachment cache rows. For schema 35 and later, the SQLite snapshot also includes stored message embeddings and their model digests. Recover external model weights, machine credentials, and keys separately. Keep the database and WAL sidecars on one host and a local filesystem; do not run the live SQLite database from NFS/SMB.

## Local snapshot workflow

```sh
intentmail archive snapshot /private-backups/intentmail/$(date -u +%Y%m%dT%H%M%SZ)
```

Review the emitted manifest summary and keep the output path private. The snapshot's `manifest.json` gives exact relative artifact paths and SHA-256 values for verification. For restore, verify every listed hash and the SQLite integrity result before installing the database and files. Restore into a stopped, clean archive directory; retain the token-encryption key separately. Never pair a database snapshot with WAL sidecars from another database state.

The SQLite Online Backup API provides a consistent database snapshot even while writes occur; this implementation additionally holds the writer reservation while copying external referenced blobs so a purge cannot invalidate the cross-file set. See [SQLite Backup API](https://sqlite.org/backup.html) and [SQLite WAL](https://sqlite.org/wal.html).

## Verify a decrypted recovery bundle

Run `intentmail archive verify-snapshot <directory>` on the recovery host before installing any files. The command checks the completed manifest, copies the database into private temporary storage, verifies SQLite integrity and row counts, and checks each referenced original and cached attachment against its expected size and hash. It prints the snapshot time, database and manifest digests, counts, and verification duration. Compare the manifest digest with a trusted backup receipt held separately. Verification time covers the local check only. To install the verified bundle, run `intentmail archive restore-snapshot <directory> <new-private-directory>` with a matching application version. The destination must be new and outside the running archive. Restore checks the files it actually copies, installs originals under the blob store, relocates cache paths, and rebuilds both mail and attachment full-text indexes. The database appears at `<new-private-directory>/intentmail.db` only after those steps succeed. A process kill can leave an incomplete destination. Retry into a fresh directory. The command operates offline; provider credentials and the separately held token-encryption key are needed to resume collection.

## Roll back an upgrade

Stop collection and keep the upgraded archive. Use the current CLI to run `intentmail archive restore-pre-upgrade <before-v…db.json> <new-private-directory> --schema <older-schema-version>`. Supply the exact schema supported by the release you are rolling back to. Keep the manifest beside its original database file. The command copies that file, checks its complete migration history and SQLite integrity, then publishes `intentmail.db` in the new directory. Point the older application at this recovered database. Its cursor and messages reflect the pre-upgrade state. This snapshot covers SQLite only. Recover any referenced original objects, attachment files, and keys from their matching backup before resuming collection.
