# IntentMail: private mail market research and product direction

Research date: 2026-12-07. Baseline: v0.5.1, repository commit `edea735`.
State: **Existing** observations and dated vendor documentation; **Proposed** product direction and release targets. No comparative product benchmark was run in this research pass.

## Decision

**Proposed:** compete as a private, server-operated mail archive and agent workspace for people who primarily work over SSH. Keep delivery with existing providers; continuously collect selected IMAP, Gmail and Microsoft Graph accounts into durable local storage; make retrieval fast, explainable and permissioned; qualify optional write actions separately.

The owner primarily accesses a development server remotely. A home desktop is a client, not a dependency for synchronization. The product must survive disconnected terminals and workstation downtime. Private host inventory, mailbox identities, message counts and backup receipts are intentionally excluded from this public repository.

“Best in market” is an ambition, not an established property. The proposed advantage is the combined quality of coverage, custody, retrieval, agent controls and operator experience. MCP, local SQLite, generic IMAP and read-only tool modes already exist elsewhere. A hands-on build-versus-integration decision is required before assuming another custom stack is the best investment.

The executable programme is **`intent-mail-3lb`**. Beads is the sole authority for work state, dependencies and completion. This document records evidence and decisions, not a second task tracker. Run `bd show intent-mail-3lb`, `bd ready --json` and `bd children intent-mail-3lb` to inspect live work.

Workstream navigation (identifiers only; consult Beads for current state):

| Area | Epic |
|---|---|
| Original MXroute copy and local search | `intent-mail-e23` |
| Provider coverage and synchronization | `intent-mail-chk` |
| Original preservation and portability | `intent-mail-mll` |
| Retrieval and grounded answers | `intent-mail-93v` |
| Permissions, privacy and credentials | `intent-mail-83f` |
| Optional drafting, sending and rules | `intent-mail-0h8` |
| Continuous operation and recovery | `intent-mail-trq` |
| SSH, CLI and private web experience | `intent-mail-lnh` |
| Comparative validation and release evidence | `intent-mail-q6h` |

## Existing foundation and gaps

**Existing, dated snapshot:** GitHub has two open issues, [#160, private MXroute copy](https://github.com/jeremylongshore/intent-mail/issues/160) and [#161, local semantic retrieval](https://github.com/jeremylongshore/intent-mail/issues/161). No pull requests remained open after the preceding consolidation. PRs #151, #169, #171, #175 and #176 were merged. The active implementation backlog was the `intent-mail-e23` epic, its five open children `.6`–`.10`, and Graph defect `intent-mail-49n`. Those identities and historical closed issues are retained.

**Existing:** source includes SQLite/FTS, Gmail and Outlook connectors, MCP, CLI/TUI, a web API, rules, token encryption and AI modules. Closed historical epics are evidence of earlier work, not proof of complete mailbox capture or current operational readiness.

| Evidence in this checkout | Consequence for proposed work |
|---|---|
| [`src/storage/schema.ts`](../src/storage/schema.ts) restricts accounts to Gmail/Outlook; stores one Graph cursor; attachment records are metadata-oriented. | Migrate the shared account/capability model and per-folder state; add durable original bytes and blobs. |
| [`src/agents/imap-connector.ts`](../src/agents/imap-connector.ts) retains a Gmail-specific configuration path. | Preserve `.6` and `.7`; qualify a generic TLS/read-only IMAP adapter. |
| [`src/connectors/outlook/client.ts`](../src/connectors/outlook/client.ts) constructs `/me/messages/delta`. | Existing `49n` owns correction to the documented per-folder delta contract, including moves and restart. |
| [`src/connectors/gmail/sync.ts`](../src/connectors/gmail/sync.ts) already implements backfill/history logic. | Audit and fault-test it; do not equate code presence with complete selected-mail coverage. |
| [`src/config.ts`](../src/config.ts) defaults to a checkout-relative data path. | Correct private storage ownership and permissions before real ingestion. |
| [`src/ai/semantic-search.ts`](../src/ai/semantic-search.ts) uses model-assisted parsing/ranking. | Distinguish that from local vector retrieval; preserve `.10` and enforce content-egress policy. |
| [`src/web/server/api-server.ts`](../src/web/server/api-server.ts) binds loopback and applies CORS without an authentication layer. | Add shared service authorization before enabling remote access; CORS is not an identity check. |
| [`src/agents/email-connector.ts`](../src/agents/email-connector.ts) can fall back to mock mail. | Make demo mode explicit; empty, disconnected and failed states must remain honest. |

The earlier `.8` text assumed that a new archive automatically reached offsite backups. The infrastructure assessment did not prove that. Its acceptance now requires explicit configured coverage; separate backup and restore work establishes protection. Likewise, recall numbers from another system were removed as rationale for `.10`: IntentMail needs its own evaluation.

**Existing, publication-time finding:** GitHub's push response reported 42 dependency alerts (4 critical, 21 high, 16 moderate, 1 low). These are reported severities, not verified runtime exploitability. The programme includes a dedicated dependency triage/remediation task that blocks archive release and requires advisory/path/reachability evidence, bounded fixes and regenerated validation. See the repository's [dependency alerts](https://github.com/jeremylongshore/intent-mail/security/dependabot) for current state.

A same-session `npm audit --json` reported 35 findings (2 critical, 10 high, 22 moderate, 1 low) on the unchanged dependency lockfile. Critical package records were the transitive `cross-spawn` and `proxy-addr`; `puppeteer` was a direct high-severity record. `intent-mail-suj` preserves this evidence and requires reconciling advisory identities, dependency paths and snapshot/scope differences. Neither raw count is a production exploit count, and no dependency fix was applied during planning.

## Market evidence

These are primary-source **vendor/project claims observed on the research date**, not independently verified performance or security findings. “Unknown” means this pass did not establish it; it does not mean a competitor lacks it. No market-share, revenue, customer-count or pricing claims are needed for this decision.

| Product/category | Documented capabilities | Implication for IntentMail |
|---|---|---|
| Mail Archiver: self-hosted archive | Optional read-only MCP with user-scoped API keys, message/attachment retrieval, bounded responses, and separate original versus reconstructed EML. [Project MCP documentation](https://github.com/s1t5/mail-archiver/blob/main/doc/MCP.md) | A private archive plus MCP is already a direct alternative. Compare original preservation, permissions, export and restore hands-on. |
| EmailEngine: integration gateway | Unified self-hosted IMAP/SMTP, Gmail API and Graph access, OAuth, webhooks and narrowed-token MCP. It connects existing accounts rather than hosting mail domains. [Introduction](https://learn.emailengine.app/docs/getting-started/introduction) | Evaluate a provider adapter boundary and operational cost before duplicating protocol maintenance. A gateway and a durable archive have different responsibilities. |
| Himalaya v3 / Neverest / pimdir: local operator stack | The November 26 release describes multi-account synchronization into SQLite plus content-addressed blobs, shared search and queued actions. Himalaya exposes MCP with separately enabled write/send capabilities. The project also reports its own benchmarks, which this study did not reproduce. [Release article](https://blog.pimalaya.org/pimalaya-goes-stable/) | Closest architectural comparator. Earlier claims that this stack has no shared local search are stale. Compare and consider integration; generic “local-first” positioning is insufficient. |
| Notmuch: local search engine | Local indexing, tagging and command-line interfaces; receipt and sending are delegated to other tools. [Project overview](https://notmuchmail.org/) | A useful lexical-search baseline and design reference, with synchronization evaluated separately. |
| Piler: archive platform | Advertises retention, tamper-evident archiving and full-text search. [Project overview](https://www.mailpiler.org/) | Original integrity and explicit retention are baseline archive concerns. Do not claim regulatory compliance from implementing a feature. |
| Superhuman Mail: productivity client | Documents agent access for search, drafting and sending through MCP; requires Ask AI and supported authentication/plan setup. [MCP documentation](https://help.superhuman.com/hc/en-us/articles/46005696690317-Superhuman-Mail-MCP-Server) | Smooth agent workflows already exist. Benchmark operator effort; differentiate with measured custody and control, not MCP availability. |
| Shortwave: AI mail workflow | Documents natural-language search, answers, drafting and inbox organization. Multi-account setup describes Gmail/Google Workspace sign-in. [AI assistant](https://www.shortwave.com/docs/guides/ai-assistant/), [account setup](https://www.shortwave.com/docs/how-tos/multi-account/) | Relevant experience benchmark. Do not infer that forwarding offers complete original-account/Sent coverage. |
| Spark: general mail client | AI Assistant supports standard IMAP as well as major providers; its storage guide distinguishes access to provider-hosted messages from local archival backup. [Assistant](https://sparkmailapp.com/help/spark-ai/ai-assistant), [storage guide](https://sparkmailapp.com/help/general/email-storage-and-backups) | Generic IMAP and AI are established capabilities. Durable independent recovery should be explicit and tested. |

The strongest research conclusion is that the field already contains credible substitutes. No exclusive capability combination or overall superiority was established. The comparison Bead requires pinned versions and the same five tasks: connect an account, find across accounts, export an original, limit an agent, and restore on a clean host. It records install effort, resource use, capability gaps, license constraints and maintenance cost, then recommends continuing, integrating or changing direction.

## Proposed product contract

**Coverage and custody.** Capture selected Inbox, Sent, archived and custom-folder mail; expose excluded, failed and pending coverage. Track source identity separately from display grouping. Forwarded copies can be grouped without deleting their distinct provenance. A remote deletion or account disconnect must not silently delete the archive. Preserve original provider-returned bytes where available and label reconstructions accurately.

**Private retrieval.** Use one query contract across clients. Apply account restrictions before retrieval, ranking, counts and snippets. FTS remains useful without any model; embeddings and attachment extraction are optional, local and resource-bounded. Derived indexes are rebuildable. Summaries cite authorized messages and can abstain.

**Trust.** Read, draft, write and send are separate capabilities enforced in the common service. Archive mode has no mailbox-write authority. Per-account policy controls ingestion and disclosure, including managed accounts. A local MCP server can still disclose mail to a cloud client: local embeddings do not make that transfer local. Secrets, raw mail and live evaluation evidence stay outside Git and shared knowledge stores.

**Optional actions.** Reuse existing draft/send/rules code, but qualify provider receipts, draft versions and ambiguous outcomes. Sending requires a separately enabled capability and approval bound to reviewed content and identity. A timeout after submission is an unknown result to reconcile, not permission to resend. A reversible action can still fail during compensation; report that honestly.

**Operation.** Synchronization runs under an unattended service independent of SSH sessions. SQLite and its WAL stay on local storage, not a shared network filesystem; clients reach a service rather than opening a shared DB. Backups name the actual source set, include blobs and consistent database state, encrypt the independent offsite copy, and use separately recoverable keys. [SQLite WAL constraints](https://sqlite.org/wal.html)

**Provider correctness.** Gmail history can expire and require a full resynchronization. Graph message delta is per folder, with continuation and delta state preserved per scope. These documented semantics, not matching mocks, drive qualification. [Gmail synchronization](https://developers.google.com/workspace/gmail/api/guides/sync), [Graph message delta](https://learn.microsoft.com/en-us/graph/delta-query-messages)

## Proposed evidence gates

All numbers below are engineering targets, not measured current results. Misses must be recorded and resolved or explicitly re-decided with evidence; never relabel them as passes.

| Gate | Proposed acceptance and measurement |
|---|---|
| Source correctness | Seeded oracle with at least 10,000 provider changes, moves, deletes and injected failures. Zero observed lost selected messages and zero duplicate source identities after recovery. Test fixtures and live-provider smoke checks are reported separately. |
| Read-only enforcement | No provider mutation in archive qualification. Authorization tests cover direct handlers and every exposed surface, not only UI visibility. |
| Retrieval latency | 100,000 synthetic messages; declared 4-vCPU/8-GiB/local-SSD reference environment; four readers during sync. Lexical p95 at most 500 ms warm and 2 s cold; hybrid p95 at most 2 s warm with model specified. Record hardware, cache preparation, corpus/model hashes and resource use. |
| Retrieval quality | Exact filters match the independent oracle. At least 100 held-out lookup questions; Recall@10 at least 0.90. Hybrid improves paraphrase Recall@10 by at least 0.10 absolute without more than 0.02 overall nDCG@10 regression. Include negative and cross-account questions. |
| Grounded assistance | Record retrieval and unsupported-answer rates on held-out missing, conflicting, stale and malicious evidence. Factual generated answers have authorized source citations or abstain; citations are not by themselves proof of factual correctness. |
| Operational readiness | Seven-day unattended pilot. No unexplained selected-message loss. Freshness within two configured intervals for at least 99% of healthy-provider samples; report outage exclusions and interventions, with at most one operator recovery intervention as the proposed bar. |
| Recovery | Consistent snapshots under concurrent writes and clean-host restore, with original/blob hashes, DB integrity, permissions and index rebuild verified. Pilot target RPO at most 24 hours and RTO at most 4 hours on documented corpus/hardware. |
| Usability and alternatives | Same five scripted workflows on pinned alternatives and IntentMail; owner workflow plus at least two consenting target-operator sessions when available. Missing sessions remain an evidence gap, not invented validation. |
| Release claims | Evidence manifest binds artifact/commit digests to checks, limitations, SBOM and operational receipts. No unresolved P0/P1 defects for archive release. Optional writes stay disabled until separately qualified. |

## Delivery boundaries and sequencing

**Proposed first slice:** private state and account schema, generic read-only IMAP, shared authorization, actual local search, and honest health. Preserve the existing e23 work and add its missing prerequisites. Corpus generation and alternative comparison can proceed independently. This makes the original private MXroute use case useful without waiting for every optional feature.

**Proposed archive qualification:** complete selected-folder coverage for all three providers, original retention, scoped unified readers, export/import, operational service, explicit backups, recovery and performance evidence. Local embeddings reuse `.10`; their release evaluation is additional to its original small-query acceptance.

**Proposed optional action qualification:** provider draft round trips, version-bound approval, durable outbox, truthful write/compensation receipts and deterministic rule preview. This does not block an otherwise qualified read-only archive release. The overall programme remains open until its child workstreams are complete or explicitly descoped.

Not part of this programme: operating an inbound SMTP/MX service, replacing provider delivery, a team helpdesk, broad CRM/calendar expansion, POP3, implementing Proton cryptography, speculative high-availability database clustering, or an unmeasured enterprise-compliance claim. Additional provider protocols require demonstrated demand and a separate scope decision.

## Relationship to the earlier workbook suite

Documents 263–274 remain dated design inputs. This research supersedes their market snapshot, GitHub-as-authoritative-tracker wording, missing-Beads observation, PR #176 blocker, and blanket Gmail exclusion for programme planning. Gmail is an explicit provider in the expanded multi-account backlog; it is not silently enabled in any deployment. Their generic IMAP, read-only-first, shared-store, scoped fetch, separate draft/send, truthful write receipts and local-embedding requirements are carried into Beads.

No runtime configuration, mail routing, provider consent or mailbox contents were changed by this research/backlog work. No new implementation PR is implied by creating the programme. Implementation proceeds through bounded Beads and reviewed evidence.
