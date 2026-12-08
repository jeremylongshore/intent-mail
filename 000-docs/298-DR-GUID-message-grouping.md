# Reversible message grouping

Status: implemented grouping and explicit legacy Graph collision recovery; release qualification is recorded in `intent-mail-m2h`. No mailbox migration or live collector deployment is implied.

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

## Recover a legacy Outlook identity collision

Normal sync still fails closed with `GRAPH_LEGACY_ID_CONFLICT` when two older mutable IDs translate to one immutable ID. No row is silently merged or discarded. Display preferences do not resolve provider identity conflicts.

Use `archive recover-graph` with the local email IDs of the copies and the row that should receive future provider updates. The archive must still be in its legacy migration phase. Both preview and apply require `read,sync` and the account's ingestion policy. They share the sync lease, admission deadlines and provider cooldown. If the failed sync is deferred, inspect `sync schedule` and use the existing explicit `sync resume` flow when permitted; recovery does not bypass admission. Provider failures during recovery persist their throttle/authentication state. Successful preview/apply preserves earlier failure history and does not declare the collector healthy.

```sh
intentmail archive recover-graph 1 --emails 42,53 --canonical 42
intentmail archive recover-graph 1 --emails 42,53 --canonical 42 --apply-plan HASH_FROM_PREVIEW
```

The equivalent MCP tool is `mail_graph_recovery`: supply `accountId`, `emailIds`, `canonicalEmailId`, then repeat with the returned `planHash` as `expectedPlanHash` to apply. Preview makes only read-only ID-translation requests. It returns the selected copies, current source IDs, attachment counts, canonical row, verified immutable identity and an evidence hash. Apply repeats provider verification and compares the full local snapshot; any intervening migration, content, attachment, source or translation change rejects the old plan. The selection is bounded to 100 emails, 1,000 attachment rows, 1,000 folder-source rows and 10,000 existing aliases. Translation requests contain at most 1,000 IDs, per [Microsoft's API contract](https://learn.microsoft.com/en-us/graph/api/user-translateexchangeids?view=graph-rest-1.0).

Schema v22 records historical-copy bindings, per-copy aliases and a durable recovery event containing the pre-change folder identities of every selected copy, including the canonical row. Read an applied event with `archive graph-recovery-log 1 HASH_FROM_PREVIEW` or MCP `mail_graph_recovery` with only `accountId` and `inspectPlanHash`; these reads are local and omit cache paths. The MCP recovery surface requires `read,sync` for inspection as well as preview/apply. The canonical row adopts the immutable provider identity. Every other selected row retains its original local email ID, body, provider-era ID, attachment IDs and cache paths. Its folder sources retain their old keys and become non-current. Original byte versions and parts are never renamed or deleted. Canonical attachments retain their local IDs/cache paths while adopting immutable provider IDs; offline retrieval can resolve those IDs to preserved old part keys. Per-copy aliases handle shared old attachment IDs without overwriting another copy's provenance.

Recovery does not advance the migration checkpoint. Resume normal sync afterward; it skips resolved historical copies and already converted canonical rows, and continues the saved migration. Later copies found on another page can be resolved against the same canonical row with a new preview. If an immutable target already belongs to a row, that row must be selected as canonical. Historical rows cannot become canonical, preventing reference chains. Subsequent folder reconciliation excludes historical copies.

Provider reads, attachment fetches and writes through a historical message ID or a superseded canonical mutable ID fail with `GRAPH_HISTORICAL_COPY`, including retained-client retries and streaming reads. Use its canonical email for current provider operations. Offline original/attachment reads still work. A historical member in `archive group` exposes `graphRecovery` with the canonical ID, original and immutable IDs, plan hash and resolution time; rebuild the grouping index first if it is pending. This provenance is account scoped and does not force two differing archived bodies into a duplicate display group.

The canonical row cannot be deleted while historical bindings reference it. Retention must handle those references explicitly. Recovery cannot reconstruct original bytes or attachments that were never captured; null source IDs and missing parts remain explicit. Display grouping remains reversible through `set-grouping`; identity recovery records a verified migration fact and has no automatic undo operation.

Microsoft documents the immutable-ID scope and migration behavior in [Outlook immutable identifiers](https://learn.microsoft.com/en-us/graph/outlook-immutable-id). Recovery never sends mailbox mutations, changes provider delivery, or deploys a collector.
