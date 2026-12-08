# Reversible message grouping

Status: grouping implementation; the complete `intent-mail-m2h` deliverable remains **in development** until legacy Graph collision recovery and its acceptance evidence are complete. No mailbox migration or live collector deployment is implied.

Duplicate and thread groups are display relationships. Each normalized email, provider identity, folder source, preserved original version and attachment remains independently retrievable. `mail_find_duplicates` continues to mean attachment-content duplicates.

## Use from SSH

Use an existing private `INTENTMAIL_ACCESS_TOKEN_FILE`. Reading requires `read`; rebuilding requires `read,sync`; changing display preferences requires `read,write`.

```sh
intentmail archive rebuild-groups 1 --limit 100
intentmail archive group 42 --kind duplicates
intentmail archive group 42 --kind thread --accounts 1,2
intentmail archive set-grouping 42 --revision 0 --duplicates separate --threads separate
intentmail archive set-grouping 42 --revision 1 --duplicates auto --threads auto
intentmail archive sources 1 --email-id 42
```

Replace example IDs with authorized account and email IDs. Rebuild returns `processed` and `remaining`; repeat bounded batches until `remaining` is zero. It reads local originals without provider requests. A normal native IMAP/Gmail/Graph sync also indexes up to 100 pending messages before releasing its account lease. Large initial archives can therefore require additional rebuild batches.

The equivalent MCP tools are `mail_message_group`, `mail_grouping_rebuild` and `mail_grouping_set`. Cross-account reads require an explicit `accountIds` list. Omitting that list selects only the anchor message's account, even if the credential permits several accounts. A narrowed account session cannot expand its scope. Unknown and unauthorized anchor IDs both return access denied.

Members include their email/account/provider IDs, current source ID, bounded subject/sender/snippet, original count and display preferences. `overrideRevision` is the compare-and-swap value for changing those preferences. A stale revision fails without modifying the preferences. Setting both options back to `auto` restores automatic grouping; it never copies, deletes or rewrites mail.

## Evidence and explanations

Duplicate grouping requires either the same verified current provider-original byte hash, or the same valid Message-ID plus a complete semantic signature. The signature includes sender, subject, date, reply/ancestry headers, decoded text/HTML and attachment hashes/metadata, including inline content IDs. It normalizes Unicode composition and CRLF line endings. Delivery recipients, aliases and trace headers do not contribute to that signature; all remain in the preserved originals.

Repeated or malformed Message-ID fields are not silently selected. Case remains significant; equivalent quoted identifiers are normalized within a conservative supported subset. A reused ID with conflicting or incomplete identity evidence produces a warning, separate duplicate records and no ambiguous ancestry link. Matching bodies or subjects alone never establish duplicates. Missing IDs can still group when verified original bytes match exactly.

Thread groups combine duplicate links, account-qualified provider thread IDs and valid References (falling back to the first valid In-Reply-To when no valid References are available). Missing-ancestor siblings can share a reference. Forwarding/Resent headers are retained as evidence but do not independently establish ancestry; a newly composed inline forward is a separate message unless ordinary reply evidence connects it. The returned links are an undirected evidence forest, not a claimed chronological reply tree. Circular references cannot create a loop in the displayed links.

Separating duplicates disables that message's automatic duplicate edges. It may still join a thread through independent provider/reference evidence. Separating threads removes all thread edges for that message. These preferences do not change whether a Message-ID is ambiguous.

The rules draw on [RFC 5322 identification fields](https://www.rfc-editor.org/rfc/rfc5322.html#section-3.6.4), [resent fields](https://www.rfc-editor.org/rfc/rfc5322.html#section-3.6.6), and [RFC 5256 threading](https://www.rfc-editor.org/rfc/rfc5256.html#section-3). This implementation deliberately omits subject-based grouping and does **not** claim full RFC 5256 REFERENCES conformance.

## Completeness and recovery

Schema v21 adds derived evidence, indexed reference tokens, a durable dirty queue, monotonic email revisions and separate display overrides. Existing mail starts queued. Relevant source/attachment/content changes invalidate evidence; unchanged replay and flag changes do not. Parsing occurs outside the write transaction; revision and sync-lease checks prevent a late parser from overwriting newer evidence. A failed batch resumes from the queue.

Current original selection uses an explicit binding, including when a provider replays an older, already-preserved byte version. Grouping and default offline attachment retrieval follow that binding; all historical originals and their parts remain retrievable by source ID. Older archives bootstrap the binding from the newest preserved version because the previous schema did not record rebinding order; their next native sync establishes the current binding.

The reader checks the entire selected account scope for pending/stale evidence and returns `GROUP_INDEX_INCOMPLETE` until rebuilding completes. Indexed candidate expansion includes visible ID collisions before assigning membership. Authorization filtering precedes group counts, snippets, ambiguity decisions and group IDs. No global hidden-copy count is exposed.

Queries are bounded to 50 explicitly selected accounts, 5,000 candidate messages and 20,000 indexed lookup keys. Exceeding these limits returns `GROUP_LIMIT`, never a partial group presented as complete. Identification parsing is bounded to 64 KiB of headers and 100 reference tokens. Semantic signatures require text and HTML individually within 1 MiB and no more than 1,000 attachments with valid byte hashes. Whole preserved originals retain the existing 64 MiB limit.

Original hashes describe bytes verified during indexing; they are not a promise that files remain available afterward. `archive sources` and `archive read-source` verify current availability and byte integrity. A missing/corrupt source, parse failure, unavailable part or reconstructed source produces explicit warnings and no invented complete semantic signature. Legacy normalized-only records can supply ancestry, but cannot prove content duplicates. After repairing a file without changing source metadata, use `archive rebuild-groups 1 --refresh-email 42` (MCP: `refreshEmailId`) once to requeue that account-owned email, then continue normal bounded rebuilds as needed.

Rebuilding shares the normal sync admission queue, deadlines and account lease, including existing provider cooldown/blocked-account admission. Local maintenance releases ownership without clearing provider failure history or claiming provider recovery.

Legacy Graph rows that translate to the same immutable provider ID still fail closed with `GRAPH_LEGACY_ID_CONFLICT`. Display grouping does not resolve that migration conflict. Its explicit source-preserving resolution remains part of the active Bead.
