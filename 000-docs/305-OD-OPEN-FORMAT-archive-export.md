# Open format archive import and export

Status: **In development**. Export and import paths are implemented and qualified against synthetic fixtures, including combined Gmail, Outlook, and IMAP archives. Third-party interoperability and clean-host recovery qualification remain open.

## Current formats

`mail_export_open_format` writes to the private `exports` directory. It accepts one `accountId` or an explicit `accountIds` list of up to 50 accounts. Every selected account must be in the caller's grant and have its own `exportsAllowed` disclosure policy. A custom output directory must remain inside the configured exports directory and pass private-path checks.

- **EML** writes one byte-identical RFC 5322 original per preserved source under `messages/`.
- **Maildir** writes those same originals under `Maildir/cur/`. Provider folders and source identities remain in the manifest; this export does not recreate provider folder trees or flags.
- **mbox** writes mboxrd-escaped records in `archive.mbox`. The manifest carries each original SHA-256, original byte count, source identity, and record offset/length. mbox readers that do not implement mboxrd may display quoting `>` characters on lines beginning with `From `.

`manifest.json` contains schema version, format, source account/provider identities, checksums, sizes, source provenance, attachment-part availability, export errors, and archive coverage. It omits account addresses, message text, OAuth credentials, and provider tokens. Provider message IDs are included to preserve source identity; treat the manifest as private archive metadata.

Only verified preserved originals are exported. Normalized-only messages and unavailable or corrupt originals are not reconstructed and presented as originals; the manifest reports coverage and per-source errors. Original MIME bytes include their MIME attachments. Attachment-part metadata records availability but is not emitted as a second copy.

## Recovery boundary

`mail_import_open_format` imports a manifest-backed IntentMail EML, Maildir, or mbox export, plus raw EML/Maildir trees and a standalone mbox file. The input must be placed inside the configured private `exports` directory. Every item is size-bounded, parsed independently, and checked against the manifest hash when one is present. Imports preserve the complete source bytes and parsed attachment parts; deterministic source identities make replay idempotent. A rerun resumes by skipping fully committed source records, while failures are returned per item. Synthetic mixed-provider round trips verify provider/account provenance and exact original hashes for all three formats; interruption after a committed item resumes without duplication.

EML and Maildir retain message bytes exactly. For mbox, the IntentMail manifest supplies original byte lengths to remove framing newline bytes after mboxrd unescaping. An external mbox without that manifest cannot prove byte-exact endings; imported records are treated as reconstructed from the decoded form. External mbox files with invalid framing fail at the container boundary. Provider folder flags, Gmail labels, Graph conversation IDs, and credentials are not recreated by open-format import. This importer does not ingest proprietary Outlook `.msg` files.

The synthetic EML import test kills a separate OS process with SIGKILL after each of three committed item boundaries, then resumes and verifies exact hashes/counts without loss or duplication. This establishes item-boundary interruption recovery for the fixture; it does not replace a clean OS-host restore with production-scale archives.

## Third-party interoperability evidence

The reproducible comparison uses pinned Himalaya v3.0.0 and Neverest v1.0.0 binaries against 120 synthetic messages in three Dovecot 2.4.5 accounts. Neverest creates and synchronizes the shared pimdir; Himalaya searches it and reads the original RFC 5322 bytes. All 120 exports matched source SHA-256, and an isolated offline recovery matched all 120 again. Mail Archiver was run from a pinned container image against the same fixture; its API returned all 120 raw messages with exact source hashes. A scoped reader saw only its assigned 40 messages, and cross-account folder lookup returned 404. Six selected raw MIME files from Himalaya and Mail Archiver are committed under `tests/fixtures/vendor-exports/`; the adjacent JSON manifest records tool/image pins and content hashes without message text. The archive importer test imports those files and verifies their preserved source hashes, including multipart attachments and Unicode headers.

This verifies synthetic EML/MIME interoperability only; it does not establish live mailbox compatibility, broad vendor support, or clean-host disaster recovery. The clean independent OS-host restore with counts, hashes, permissions, key source and elapsed-time receipt remains open under `intent-mail-yyt`. Keep that Bead open until the restore acceptance evidence is recorded.
