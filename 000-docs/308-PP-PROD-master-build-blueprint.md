# IntentMail master build blueprint

| Record | Value |
|---|---|
| Document / type | IM-BUILD-308 · product blueprint and release decision contract |
| Schema / template | 1.0.0 / Blueprint Docs 3.0.0, project brief, PRD and release plan |
| Status / classification | Proposed for owner review · public engineering specification |
| Owner / reviewers | Product owner owns scope and release. Archive maintainer reviews implementation. Independent evaluator reviews measurements. |
| Created / updated / review | 2026-12-24 / 2026-12-24 / before candidate selection and whenever routing, schema or policy changes |
| Sources / assumptions / unknowns | S1–S5 below. Host and forwarding roles are owner-provided. Live coverage, recovery and comparative outcome require evidence. |
| Related / supersession | Current build direction for the [original suite](263-DR-INDX-mailbox-upgrade-index.md). Retains its historical decisions. Normative measurements live in [the acceptance register](309-TQ-CASE-master-build-qualification.md). |

## What earns a release

An operator traveling with an SSH client can find the correct original mail, explain why two copies appear, obtain a cited answer or an explicit abstention, and recover the archive after losing the server. The desktop can be powered off throughout. Workspace remains the delivery authority. The private archive serves local queries and can be rebuilt independently of the search index.

**REL-B01, read-only release.** The product owner signs one immutable candidate only after AC-B01 through AC-B10 pass on that revision or its identical built artifact, the existing programme gates pass, and no P0/P1 defect is open. A closed implementation issue is evidence to investigate. It cannot stand in for a candidate test. A failed optional capability is disabled and excluded from the manifest. Required capabilities cannot be removed by relabeling them optional.

**REL-B02, comparative claim.** After REL-B01, AC-B11 and AC-B12 must pass to describe measured leadership. Name the workflows, versions, systems and date in the claim. Six operators and two alternatives can establish a result for that study. A universal “best in the world” remains unproven. A tie, insufficient participants or a failed gate produces an explicit inconclusive or failed result.

## Architecture and build decisions

| Objective and operator story | Design decision and trust boundary | Owning epic and exit |
|---|---|---|
| OBJ-B1 / STORY-B1. While traveling I can verify what arrived and explain a duplicate. | ADR-B1. Forwarding routes converge at one selected Workspace mailbox. Collect selected server folders read-only on the dev server. Track source identity, folder membership, delivery evidence and original bytes separately. Grouping is a reversible view. A direct connector needs a separately approved coverage gap, scope and retention policy. | intent-mail-3lb.3 · AC-B01–03 |
| OBJ-B2 / STORY-B2. I can retrieve an exact or paraphrased message and inspect the evidence for a summary. | ADR-B2. One account-scoped query contract for CLI and MCP. Apply authorization before retrieval and before dereferencing citations. Indexes are disposable derived data. Keep local-only processing on the host, including failure paths. | intent-mail-93v and intent-mail-e23 · AC-B04–06 |
| OBJ-B3 / STORY-B3. I can leave the service running and recover it onto another host. | ADR-B3. Collector and private store live on the SSH host. Persist cursors, immutable originals and configuration needed for recovery. Offsite encrypted backups and independently accessible keys must survive loss of that host. Export remains independently readable. | intent-mail-trq · AC-B07–09 |
| OBJ-B4 / STORY-B4. I know what the candidate can safely do and why I would use it over an alternative. | ADR-B4. Reviewed writes have a separate grant and qualification boundary. Release evidence binds the exact candidate, operator outcome, policy and data scope. | intent-mail-q6h and intent-mail-3lb.4 · AC-B10–12 |

**Coverage boundary.** A forward can establish that a copy reached Workspace. It cannot establish completeness of an upstream account, its Sent folder, historical mail or deleted items. State these exclusions on enrollment and in every parity receipt. An upstream provider retry, a second delivery addressed through another route and a single message in two labels require different remedies. A routing change needs observed delivery-path evidence and verification that the intended route still delivers. Similar subjects, bodies or Message-IDs alone cannot authorize deletion.

**Failure handling.** On revoked access, halt that account, retain its last durable cursor and expose a recovery action. On a partial page, retry from durable state. On a hash mismatch or partial backup, withhold completion. On a stale index, expose the coverage watermark. If the selected model or citation is unavailable, return the limitation. A restored instance starts offline with collection and sending disabled until the operator verifies its scope.

## Build sequence and decision authority

| Stage | Entry and deliverable | Who decides / what blocks advancement |
|---|---|---|
| 1 · Freeze the candidate | Select an integrated revision, exact dependency lock, schema, provider scopes, corpus seed and machine profile. Record mappings for every enabled surface. | Maintainer rejects incompatible migrations and unreviewed write paths. Integration work is visible in [PR 216](https://github.com/jeremylongshore/intent-mail/pull/216). |
| 2 · Qualify the archive | Execute topology, identity, policy, search and SSH tests on an isolated candidate. Retain synthetic receipts and failure cases. | Archive and retrieval reviewers verify AC-B01–06 and the export/policy tests before starting the live pilot. |
| 3 · Prove operation | Freeze intervals and exclusions, start the seven-day read-only pilot, then restore offsite onto an independent host. | Operations reviewer signs AC-B07–09. Missing access, destination or independently held key blocks the relevant gate. |
| 4 · Release | Reconcile published capabilities, tests, packaging, migration and rollback to one artifact. | Product owner records REL-B01 or hold with offending criterion and Bead. |
| 5 · Measure leadership | Freeze the study before collecting outcomes. Execute all comparison arms and independently replay the evidence. | Evaluator signs methods and raw aggregate results. Product owner owns REL-B02 language. |

## Evidence and unresolved decisions

| Source | State | What it establishes |
|---|---|---|
| S1 · Owner workflow and routing decision, 2026-12-24 | provided | SSH dev server is primary, home desktop is optional, forwarded mail converges at Google Workspace. Actual route coverage remains unknown until AC-B01. |
| S2 · [Historical PRD](265-PP-PROD-mailbox-upgrade-prd.md), [market research](275-RA-ANLY-private-mail-market-research.md), [operator comparison](290-RA-ANLY-private-mail-operator-comparison.md) | verified documents | The comparison used 120 synthetic messages. Cold-start cost, export interoperability and original recovery matter to this segment. No independent human timing was established. |
| S3 · [Blueprint template catalog](https://github.com/jeremylongshore/intent-blueprint-docs/blob/7e54441391c900b5a355467c55e182dfa5d03e11/skills/blueprint-docs/references/template-catalog.md) and [quality contract](https://github.com/jeremylongshore/intent-blueprint-docs/blob/7e54441391c900b5a355467c55e182dfa5d03e11/skills/blueprint-docs/references/quality-contract.md) | verified method | Supplies the traceability, release, evidence and review structure. |
| S4 · Beads programme intent-mail-3lb, [release evidence PR](https://github.com/jeremylongshore/intent-mail/pull/211), [grouping guide](298-DR-GUID-message-grouping.md) | verified records | Existing delivery work and historical evidence. A provider, model or recovery receipt qualifies only its tested scope. |
| S5 · Acceptance register | derived / proposed | Inherits numeric retrieval and pilot floors from Beads. Human trial sizes and win margins are proposed design thresholds, pending product-owner review before enrollment. |

Private mail, employer data, identities, credentials, original headers and raw operational receipts stay outside public artifacts. Use synthetic mail for public reproductions. Live comparison, backup destination, independent key access and consenting study participants are qualification prerequisites. Owner approval of this planning work does not itself establish those prerequisites. No jurisdiction-specific compliance or certification claim is part of this release decision.
