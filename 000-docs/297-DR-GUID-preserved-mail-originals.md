# Preserved mail originals and attachments

**Existing implementation:** schema v20 adds a private, content-addressed original and attachment store for native IMAP, Gmail and Microsoft Graph sync. Bead `intent-mail-c0q` records qualification and publication evidence. This guide describes preservation and retrieval; portable mailbox export, retention, backup and clean-host restore remain in their own Beads.

## What is preserved

IMAP captures the complete bounded `BODY.PEEK` response before MIME parsing. Gmail saves the decoded `format=raw` response before processing the FULL representation and attachment responses. Graph streams message `/$value` and file/item attachment `/$value` responses into the store. Native collectors make read-only provider requests.

`provider-original` means the exact bytes returned by that provider endpoint. Graph can render MIME from its own internal representation; this is not a claim that those bytes equal an earlier SMTP delivery. Reconstructed EML has separate `reconstructed` provenance. The native collectors never substitute reconstructed EML when a provider original is unavailable.

Each source record retains account, folder, epoch, remote identity, SHA-256, byte count, provenance and parsing status. Distinct hashes for the same provider identity are separate versions. IMAP attachment identifiers are stable within its source identity; Gmail and Graph retain provider attachment IDs. Inline Gmail parts without an attachment endpoint receive local `gmail:part:<partId>` identifiers. Filenames and provider IDs never contribute to a filesystem path.

Graph reference attachments remain metadata with `REFERENCE_ATTACHMENT` availability. They are not fetched as empty files or followed to an external download host. File and item attachment responses are archived; item MIME can differ in byte count from Graph's attachment metadata, so the preserved hash and byte count describe the actual response. HTTP Content-Length, when present without content encoding, is checked independently.

## Durability and failure behavior

Objects live beside the configured database under `blobs/objects/sha256/<prefix>/<prefix>/<sha256>`. Staging uses unique private files under `blobs/objects/staging`. Directories require mode 0700; regular files require mode 0600, ownership by the current user and one hard link. Unsafe paths fail closed.

Writes stream in bounded chunks, enforce a 64 MiB object ceiling, hash and fsync bytes, atomically rename the completed object, and fsync the affected directories before inserting its database reference. IMAP also applies its configured, potentially smaller, message limit. Gmail requests bounded JSON responses and decodes base64url in chunks, rejecting malformed or noncanonical encodings. Graph consumes a bounded byte stream with a 60-second body deadline and cancellation checks.

A failed or cancelled write does not publish a partial object as complete. A process killed during staging may leave a private, unreferenced `.partial`; automatic orphan collection is not implemented. A crash after object publication but before the database commit can likewise leave an unreferenced complete object. Neither case advances a source cursor. These files must not be mistaken for database-backed preservation evidence.

The original record is saved before parsing, so parse or attachment failures retain the original and a fixed diagnostic. Parsed email binding shares the page/cursor transaction. Failure rolls back that binding and cursor together. Files are rehashed before binding and on retrieval. `parseStatus: parsed` describes successful ingestion, **not current physical integrity**; availability is checked separately. Missing or corrupt preserved attachments fail explicitly instead of silently falling back to provider bytes or an evictable cache.

## Existing archives

Gmail cursors and Graph jobs created before preservation trigger a bounded rescan once, retaining ordinary lease, quarantine and checkpoint rules. Their `archiveVersion` marker makes the transition resumable. IMAP fills missing original records for still-present source identities during its ordinary metadata reconciliation, respecting the message/page budgets and UIDVALIDITY.

Mail deleted from a provider before preservation cannot be reconstructed into an authentic original. Normalized rows remain in the database. The source listing reports `coverage.withoutPreservedSource`; a successful sync does not certify that every historical normalized row has recoverable original bytes. Coverage counts are metadata counts; `blobIntegrity: see-item-availability` directs callers to the verified per-item result.

## SSH and MCP access

Use the normal private credential file with a `read` grant scoped to the account:

```sh
intentmail archive sources 1 --limit 100
intentmail archive sources 1 --email-id 42
intentmail archive sources 1 --after-id 100 --limit 100
intentmail archive read-source 1 123 --offset 0 --limit 262144
```

`sources` returns hashes, byte counts, provenance, parsing diagnostics, original/part availability and keyset pagination. Pending and failed originals are included when no email filter is supplied. It does not expose filesystem paths or provider error bodies.

`read-source` returns JSON with base64 `content`, the whole-original `sha256` and `size`, and `nextOffset`. Decode each chunk and continue until `nextOffset` is null. The default chunk is 256 KiB and the maximum is 1 MiB. Every chunk request verifies the entire original first; this favors integrity over throughput and can read up to 64 MiB per call.

The equivalent scoped MCP tools are `mail_list_originals` and `mail_get_original`. Foreign and nonexistent source IDs return the same access denial. Local attachment listing/retrieval also uses preserved data once available, including native IMAP, without loading provider credentials. Explicit attachment export retains its existing separate `export` capability and disclosure controls. A client receiving original bytes receives message content, so its existing account disclosure policy still applies.

## Qualification evidence

Synthetic storage tests exercise binary and empty attachments, hash deduplication, unsafe paths, truncated/oversized streams, cancellation of a stalled iterator, revocation during a write, rollback of source/cursor binding, corruption, missing objects and a real subprocess killed mid-write. IMAP tests cover nested MIME, Unicode, missing bodies, a MIME parser failure with retained bytes, offline retrieval and old-row reconciliation. Gmail and Graph exercise their real clients against synthetic provider responses, upgrade rescans, restart/replay, exact byte reads, malformed metadata, oversized/truncated responses and provider-specific attachment cases. Graph also tests cancellation of a stalled response body.

Direct MCP handlers and actual credential-file CLI subprocesses test bounded reconstruction, scope denial and missing-object reporting. The existing Dovecot integration lane qualifies native IMAP behavior. Test commands, counts, exact source SHA and CI runs are recorded in Beads when qualification completes. No live mailbox migration or deployed collector change is implied by these synthetic tests.
