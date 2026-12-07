---
blueprint:
  approvers: []
  assumptions:
    - "The assignment's agreed upgrade is the decision input. This record does not replace Jeremy's approval of the prose."
  authors: []
  classification: internal
  documentId: DOC-INTENTMAIL-UPGRADE.ARCHITECTURE-DECISION-RECORD
  documentType: architecture-decision-record
  generatedAt: "2026-12-07T21:00:00.000Z"
  humanReview:
    required: true
    status: not-started
  owner: Jeremy Longshore
  relatedArtifacts:
    - DOC-INTENTMAIL-UPGRADE.PRD
    - DOC-INTENTMAIL-UPGRADE.ARCHITECTURE-DESCRIPTION
    - https://github.com/jeremylongshore/intent-mail/issues/160
    - https://github.com/jeremylongshore/intent-mail/issues/161
  reviewers: []
  schemaVersion: 1.0.0
  sourceHashes:
    SRC-CANON: sha256:9283b7379d5db5c26ff7f7b1a7ed3cf919ec6fd15c930ad3613f7d50db79b6f2
    SRC-CLAUDE: sha256:08fbb93afed66948260fd3bfc964775958dcb047a5300e1f8738cb2a69926179
    SRC-COMP: sha256:27a3ca7fd6de686eb87ef3f362b596a2f45ffce09736802d131815fa26263b80
    SRC-DIVE: sha256:356c485628e5d0a79924d6ed496434754550ca639c264ff2e93c7b020f92e7f5
    SRC-IMAP-PLAN: sha256:f86c9575728679d9b8792218320e24d1d4810d5b724642798e7b5933925138db
    SRC-PITCH: sha256:92d9862c71bc4b8aa15dae96d5e4f6c78751d9364a42dabf1a01b758dcfe5784
    SRC-SYNC: sha256:be1a2c11d80f7b8cdc314fe6b7a8f74450ab6579f1a12f1ffad51e054394853f
  sourceRefs:
    - SRC-ASSIGNMENT
    - SRC-CANON
    - SRC-CLAUDE
    - SRC-COMP
    - SRC-DIVE
    - SRC-GH-160
    - SRC-GH-161
    - SRC-IMAP-PLAN
    - SRC-PITCH
    - SRC-SYNC
  status: draft
  supersedes: []
  templateVersion: 3.0.0
  unknowns:
    - "No reviewer has accepted these decisions as an ADR."
    - "Draft-id namespace is undecided."
  updatedAt: "2026-12-07T21:00:00.000Z"
---

# Architecture Decision Record: IntentMail Upgrade

> [!IMPORTANT]
> Draft. Aligned with the section shape of template `02_adr` version 3.0.0. Not a claim of conformance to ISO/IEC/IEEE 42010:2022.

## How to use this workbook

One workbook holds the decisions this upgrade needs. Each `ADR-` id is a separate decision. None is marked accepted by a reviewer.

## Status and ownership

| Decision | Authority | State | Evidence | Date |
|---|---|---|---|---|
| ADR-LOCAL-SEARCH | Jeremy Longshore | Proposed from the agreed upgrade. Not reviewer-accepted. | SRC-PITCH, SRC-ASSIGNMENT | 2026-12-07 |
| ADR-IMAP-PRIMARY | Jeremy Longshore | Proposed. | SRC-ASSIGNMENT, SRC-COMP | 2026-12-07 |
| ADR-READONLY-FIRST | Jeremy Longshore, via #160 | Proposed. Conflicts with the pitch's draft step until the later slice. | SRC-GH-160, SRC-PITCH | 2026-10-24 and 2026-12-07 |
| ADR-SEND-GATE | Jeremy Longshore | Proposed. | SRC-ASSIGNMENT | 2026-12-07 |
| ADR-GOOGLE-OFF | Jeremy Longshore | In force for this deployment since the key removal. | SRC-CLAUDE | 2026-08-09 |
| ADR-ROW-SHAPE | Unassigned implementer, under Jeremy's product owner role | Proposed. | SRC-CANON, SRC-DIVE | 2026-12-07 |

## Context and decision drivers

| Claim | State | Source or next action | Owner |
|---|---|---|---|
| Search on the live server is the December 2025 plan's success criterion | provided | SRC-IMAP-PLAN | Jeremy Longshore |
| The agreed offer searches the local copy | provided | SRC-PITCH, SRC-ASSIGNMENT | Jeremy Longshore |
| #160 is read-only: EXAMINE and BODY.PEEK | provided | SRC-GH-160 | Jeremy Longshore |
| The pitch writes a draft into Drafts and treats send as a separate step | provided | SRC-PITCH | Jeremy Longshore |
| Google keys stay removed | verified | SRC-CLAUDE | Jeremy Longshore |
| Shipped SQL is SQLite FTS5; the canonical model shows Postgres GIN DDL and a libsql note in the sync strategy | provided | SRC-CANON, SRC-SYNC, SRC-DIVE | Jeremy Longshore |
| Three provider enums: database `gmail`/`outlook`; account store also `imap`; rules also `fastmail` | provided | SRC-DIVE | Unassigned |

Drivers: token use, privacy of the archive, MXroute as the real host, and the honest gap that 0.5.1 cannot fill the store.

## Alternatives and evaluation

No alternative is given a score. The sources already reject some of them.

| Decision | Options that were in the sources | What the sources say |
|---|---|---|
| ADR-LOCAL-SEARCH | Local FTS first. Live IMAP SEARCH as the product. Cloud re-rank of subject, sender, and a 500-character preview. | Pitch and #160 choose the local index. The December 2025 plan chooses IMAP SEARCH. Today's semantic tool is the cloud preview. #161 replaces that default later. |
| ADR-IMAP-PRIMARY | Generic IMAP as the path for this deployment. Gmail OAuth first, IMAP as a 30-second fallback. Forward mail into Gmail. | The December 2025 plan is the fallback framing. The assignment and CLAUDE.md make IMAP the path and forbid turning Google back on. |
| ADR-READONLY-FIRST | Never write, including no drafts. Read-only first, drafts later, send still gated. Write flags in the same epic as the first fetch. | #160 is never-write for that issue. The pitch wants drafts. The December 2025 plan writes flags in the same epic. The competitor research puts writes after the read-only copy. |
| ADR-SEND-GATE | Send tool always present and trusted to the model. Send absent unless enabled, then draft id plus confirmation. | Assignment and competitor research choose the gate. Himalaya and HEY are cited there as patterns, not as dependencies. |
| ADR-GOOGLE-OFF | Re-add keys so semantic search and Gmail IMAP work. Leave them unset. | CLAUDE.md and the assignment choose unset. |
| ADR-ROW-SHAPE | Keep three provider enums. One account type plus a backend. Move to the canonical model's Postgres DDL or to libsql. | Deep dive and competitor research choose one account type. Shipped store stays SQLite. Postgres DDL and libsql are not adopted. |

## Decision and rationale

**ADR-LOCAL-SEARCH.** Primary search is SQLite FTS5 on the local copy. Live IMAP SEARCH is only the fallback when a body was never stored. Median under 500 ms is #160's target, not a result. Cloud re-rank is not the default. #161 adds local embeddings after the copy exists.

**ADR-IMAP-PRIMARY.** For this deployment the connector is generic IMAP. Presets are data, listed in REQ-PRESETS. Gmail and Outlook OAuth remain in the package behind their env gates for other users. This deployment does not turn them on. JMAP is a later writer of the same rows, not the first connector.

**ADR-READONLY-FIRST.** #160 does not write. It opens with EXAMINE and fetches with BODY.PEEK. A sync does not mark mail read. Draft APPEND is a later slice. Until that slice, the product does not claim a draft appears in the person's mail app.

**ADR-SEND-GATE.** Send stays off unless explicitly enabled. The tool is unregistered when the flag is off, so the model is not asked to refrain. When the flag is on, the call names an existing draft id, and the client confirms recipients, subject, and body first. The draft-id namespace is an unknown.

**ADR-GOOGLE-OFF.** Do not set `GMAIL_*` or `GCP_*` on this deployment. Do not add them to make semantic search or Gmail IMAP "work."

**ADR-ROW-SHAPE.** One account type and a backend field replace the three enums. Messages map toward the canonical Message, Thread, Label, and Draft types. Folder path is the IMAP label. The database remains SQLite with FTS5. The canonical model's Postgres indexes and the sync strategy's libsql and Redis lines are not this decision.

## Consequences and risks

| Risk ID | Cause | Consequence | Control | Owner |
|---|---|---|---|---|
| RISK-EMPTY-INDEX | Connector not built | No mail to search | TASK-CONNECTOR | Jeremy Longshore |
| RISK-ACCIDENTAL-SEND | Send left registered | Unconfirmed submission | CTRL-SEND-ABSENT | Jeremy Longshore |
| RISK-CLOUD-PREVIEW | Semantic tool still the default | Previews leave the machine | TASK-EMBED | Jeremy Longshore |
| RISK-UID-RESET | Validity change deletes local folder rows | Operator may think mail was lost on the server | Say so in the sync result. The server copy is unchanged because the session is read-only. | Unassigned |
| RISK-ENUM-DRIFT | Check constraint rejects `imap` | Account cannot be saved | TASK-ACCOUNT-TYPE | Unassigned |

Tradeoff: the first milestone will not show drafts in Roundcube or Thunderbird. That is the #160 constraint. The pitch's draft step waits.

Tradeoff: keyword search will miss paraphrases until #161. The product must say that, which the pitch already does.

## Implementation and validation

| From ID | Relationship | To ID | Rationale |
|---|---|---|---|
| ADR-LOCAL-SEARCH | traces-to | TASK-MCP-SEARCH | MCP search hits FTS |
| ADR-IMAP-PRIMARY | traces-to | TASK-CONNECTOR | Build the any-host client |
| ADR-READONLY-FIRST | traces-to | TASK-SYNC | EXAMINE and BODY.PEEK |
| ADR-READONLY-FIRST | traces-to | CTRL-READONLY | The control for that task |
| ADR-SEND-GATE | traces-to | TASK-SEND-GATE | Later, gated send |
| ADR-GOOGLE-OFF | traces-to | CTRL-NO-GOOGLE | Keys stay absent |
| ADR-ROW-SHAPE | traces-to | TASK-ACCOUNT-TYPE | Collapse the enums |
| CTRL-READONLY | traces-to | TEST-PEEK | Prove no Seen flag |
| CTRL-NO-GOOGLE | traces-to | TEST-NO-SECRETS | Config expectation |

Revisit triggers: a reviewer rejects read-only-first; MXroute stops speaking IMAP; #160's checklist changes. Supersession: a later ADR names the id it replaces. Nothing here supersedes a prior ADR id, because this folder had none.

## Human review

- **Required:** Yes
- **Status:** Not started
- **Reviewers:** Unassigned
- **Approval evidence:** Unknown. Listing a decision above does not accept it.
