---
blueprint:
  approvers: []
  assumptions:
    - "Tasks name work. They do not create GitHub issues, beads, or pull requests."
    - "No duration estimate is made. The December 2025 plan's hour figures are not reused."
  authors: []
  classification: internal
  documentId: DOC-INTENTMAIL-UPGRADE.TASK-PLAN
  documentType: task-plan
  generatedAt: "2026-12-07T21:00:00.000Z"
  humanReview:
    required: true
    status: not-started
  owner: Jeremy Longshore
  relatedArtifacts:
    - DOC-INTENTMAIL-UPGRADE.PRD
    - https://github.com/jeremylongshore/intent-mail/issues/160
    - https://github.com/jeremylongshore/intent-mail/issues/161
  reviewers: []
  schemaVersion: 1.0.0
  sourceHashes:
    SRC-COMP: sha256:27a3ca7fd6de686eb87ef3f362b596a2f45ffce09736802d131815fa26263b80
    SRC-DIVE: sha256:356c485628e5d0a79924d6ed496434754550ca639c264ff2e93c7b020f92e7f5
    SRC-IMAP-PLAN: sha256:f86c9575728679d9b8792218320e24d1d4810d5b724642798e7b5933925138db
  sourceRefs:
    - SRC-ASSIGNMENT
    - SRC-COMP
    - SRC-DIVE
    - SRC-GH-160
    - SRC-GH-161
    - SRC-IMAP-PLAN
  status: draft
  supersedes: []
  templateVersion: 3.0.0
  unknowns:
    - "No owner, no estimate, no start date."
    - "Beads e23.6 through e23.10 are named by the issues and are not in this clone's issue log."
  updatedAt: "2026-12-07T21:00:00.000Z"
---

> **2026-12-07 supersession notice:** Historical workbook, not the live task tracker. Beads programme `intent-mail-3lb` now contains the executable work; e23.6–e23.10 are present and preserved in the active Dolt database. PR #176 has been fixed and merged. Document 275 supersedes the planning/status assumptions below. Do not update the tables below as task state. See [current research](275-RA-ANLY-private-mail-market-research.md).

# Task Generation: IntentMail Upgrade

> [!IMPORTANT]
> Draft work breakdown. Filing or editing issues is out of scope for this suite.

## How to use this workbook

Map tasks to the existing issues. Do not treat a task row as permission to open a pull request.

## Input set

| Input | Role |
|---|---|
| REQ-* in the PRD | What must be true |
| ADR-* | Which design was selected |
| #160 body | e23.6 host, e23.7 sync, e23.8 store, e23.9 MCP search |
| #161 body | e23.10 local embeddings, after #160 |
| December 2025 IMAP plan | Connector tactics to keep or drop, not the task list to copy |
| Deep dive | Where the code is split today |

Keep from the December 2025 plan, per the competitor research: a real IMAP client, a real SMTP client, encrypted credentials, per-folder UIDVALIDITY and highest UID, full refetch on validity change, special-use folders, SMTP on 465 and on STARTTLS.

Drop from that plan: Gmail-first framing, live IMAP SEARCH as the product, flag writeback in the first epic, a migration numbered v2 (schema is already at v6), and the hour estimates.

## Decomposition method

Split by the #160 checklist, then by the gaps the checklist does not name but the PRD requires: shared surfaces, one account type, the later send gate, and honest deletes. #161 is one task because its body is one bead and it is blocked.

Order is dependency order, not a schedule. No stack is assumed beyond the SQLite store that already exists and the IMAP protocol #160 names. The research suggests imapflow because the tree already uses it and because #176 fails in the Gmail-only `status()` call. That library choice is **derived**, confidence 0.6, method "the deep dive names the failing call." A reviewer can pick another IMAP library. It is not a requirement id.

## Task registry

| Action ID | Statement | Owner | State | Due condition | Closure evidence |
|---|---|---|---|---|---|
| TASK-CONNECTOR | New IMAP client with host, port, and TLS. Presets as data. Replace the Gmail-hardcoded client. Maps to e23.6. Handle `status()` false. | Unassigned | not started | AC-HOST and AC-PRESETS | TEST-DOVECOT |
| TASK-ACCOUNT-TYPE | Widen storage so an IMAP account can be saved. One account type and a backend field. | Unassigned | not started | REQ-CANON | Account insert of an IMAP backend in TEST-DOVECOT |
| TASK-STORE | Password from SOPS or a command. Database file outside the repo, directory 700, file 600. Maps to e23.8. Record what backups capture. The backup set was not specified. | Unassigned | not started | AC-SECRETS | TEST-NO-SECRETS |
| TASK-SYNC | INBOX and Sent, UIDVALIDITY and last UID, EXAMINE, BODY.PEEK. Maps to e23.7. Polling satisfies incremental sync. IDLE is allowed by the issue text and is deferred until UID sync is solid, which is the research note's sequence. | Unassigned | not started | AC-SYNC | TEST-UID, TEST-PEEK |
| TASK-MCP-SEARCH | MCP search reads FTS. Measure median against the 500 ms target. Maps to e23.9. Do not log message text. | Unassigned | not started | AC-SEARCH | TEST-FTS |
| TASK-FETCH | Fetch returns selected bodies only. | Unassigned | not started | AC-FETCH | TEST-FETCH-SCOPE |
| TASK-SURFACES | CLI, Discord, and the web API use the same rows as MCP. Remove the mock fallback. Not a #160 checkbox. | Unassigned | not started | AC-SURFACES | TEST-NO-MOCK |
| TASK-SEND-GATE | After read-only sync: APPEND to `\Drafts` only if write is enabled. Register send only if a second flag is on. Send takes a confirmed draft id. | Unassigned | not started | AC-SEND-OFF, AC-SEND-ON | TEST-SEND-ABSENT |
| TASK-HONEST-DELETE | Until writes exist, keep `deletedFromProvider: false`. When writes exist, return true only with the server reply. | Unassigned | not started | REQ-AUDIT | A test that a refused EXPUNGE stays false. Not yet numbered. |
| TASK-EMBED | Local index, local model, fuse with FTS, checked-in eval. Maps to e23.10 and #161. | Unassigned | blocked | AC-EMBED | TEST-EMBED-LOCAL |

## Dependencies and blockers

| Task | Blocked by | Note |
|---|---|---|
| TASK-SYNC | TASK-CONNECTOR, TASK-ACCOUNT-TYPE, TASK-STORE | Login and a legal account row |
| TASK-MCP-SEARCH, TASK-FETCH | TASK-SYNC | Need rows |
| TASK-SURFACES | TASK-SYNC | Empty store is not a demo |
| TASK-SEND-GATE, TASK-HONEST-DELETE | TASK-SYNC | #160 stays read-only |
| TASK-EMBED | TASK-SYNC and TASK-MCP-SEARCH | #161 text |
| All | Human review of the PRD | This suite is a draft |

#176 (dependency bump) fails typecheck in the Gmail-only IMAP file. The replacement client is the fix. Patching that file alone is the research note's "wasted work" line. This task plan does not merge that pull request.

## Estimate method and confidence

**unknown:** No estimate method was chosen. Hour figures in `000-docs/005-PP-PLAN-imap-smtp-connector.md` assumed a different search design and a Gmail app-password milestone. They are not estimates for these tasks. Confidence in any duration would be invented. Next action: an implementer sizes TASK-CONNECTOR after reading the IMAP client they will replace.

## Delivery traceability

| From ID | Relationship | To ID | Rationale |
|---|---|---|---|
| STORY-CONNECT | traces-to | TASK-CONNECTOR | Host client |
| STORY-STORE | traces-to | TASK-STORE | Secret and file |
| STORY-SYNC | traces-to | TASK-SYNC | UID sync |
| STORY-SEARCH | traces-to | TASK-MCP-SEARCH | Local search |
| STORY-FETCH | traces-to | TASK-FETCH | Body fetch |
| STORY-SURFACES | traces-to | TASK-SURFACES | Shared readers |
| STORY-SEND-GATE | traces-to | TASK-SEND-GATE | Gated send |
| STORY-EMBED | traces-to | TASK-EMBED | #161 |
| AC-HOST | traces-to | TASK-CONNECTOR | Criterion |
| TASK-CONNECTOR | traces-to | TEST-DOVECOT | Proof |
| TASK-SYNC | traces-to | TEST-UID | Proof |
| TASK-SYNC | traces-to | TEST-PEEK | Proof |
| TASK-MCP-SEARCH | traces-to | TEST-FTS | Proof |
| TASK-FETCH | traces-to | TEST-FETCH-SCOPE | Proof |
| TASK-SURFACES | traces-to | TEST-NO-MOCK | Proof |
| TASK-STORE | traces-to | TEST-NO-SECRETS | Proof |
| TASK-SEND-GATE | traces-to | TEST-SEND-ABSENT | Proof |
| TASK-EMBED | traces-to | TEST-EMBED-LOCAL | Proof |
| ADR-ROW-SHAPE | traces-to | TASK-ACCOUNT-TYPE | Enum collapse |
| RISK-DELETE-LIE | traces-to | TASK-HONEST-DELETE | Honest delete |

### Shared module: requirements

The requirement statements live in the PRD. This plan does not restate them with different wording.

| Requirement ID | Statement | Evidence state | Verification |
|---|---|---|---|
| REQ-CONNECTOR | See PRD | provided | TASK-CONNECTOR |
| REQ-SYNC | See PRD | provided | TASK-SYNC |
| REQ-EMBED | See PRD | provided | TASK-EMBED |

### Shared module: risk-controls

| Risk ID | Cause | Consequence | Control | Owner |
|---|---|---|---|---|
| RISK-SCOPE-CREEP | Implementing the December 2025 plan unchanged | Live server search and early flag writes | This decomposition section | Jeremy Longshore |
| RISK-EMPTY-INDEX | TASK-CONNECTOR not done | No mail to search | The task itself | Unassigned |

## Evidence register

| Claim | State | Sources | Owner |
|---|---|---|---|
| #160 and #161 checklists | provided | SRC-GH-160, SRC-GH-161 | Jeremy Longshore |
| What to keep and drop from the 2025 plan | provided | SRC-COMP, SRC-IMAP-PLAN | Jeremy Longshore |
| Effort hours | unknown | Not estimated | Unassigned |

## Human review

- **Required:** Yes
- **Status:** Not started
- **Reviewers:** Unassigned
- **Approval evidence:** Unknown.
