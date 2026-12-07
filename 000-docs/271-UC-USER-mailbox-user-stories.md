---
blueprint:
  approvers: []
  assumptions:
    - "Stories restate the PRD for delivery. They do not add scope."
  authors: []
  classification: internal
  documentId: DOC-INTENTMAIL-UPGRADE.USER-STORIES
  documentType: user-stories
  generatedAt: "2026-12-07T21:00:00.000Z"
  humanReview:
    required: true
    status: not-started
  owner: Jeremy Longshore
  relatedArtifacts:
    - DOC-INTENTMAIL-UPGRADE.PRD
    - DOC-INTENTMAIL-UPGRADE.ACCEPTANCE-CRITERIA
    - DOC-INTENTMAIL-UPGRADE.TASK-PLAN
  reviewers: []
  schemaVersion: 1.0.0
  sourceHashes:
    SRC-PITCH: sha256:92d9862c71bc4b8aa15dae96d5e4f6c78751d9364a42dabf1a01b758dcfe5784
  sourceRefs:
    - SRC-ASSIGNMENT
    - SRC-GH-160
    - SRC-GH-161
    - SRC-PITCH
  status: draft
  supersedes: []
  templateVersion: 3.0.0
  unknowns:
    - "No story has an implementer."
    - "No acceptance review has been held."
  updatedAt: "2026-12-07T21:00:00.000Z"
---

# User Stories: IntentMail Upgrade

> [!IMPORTANT]
> Draft backlog derived from the PRD. Not observed user quotes.

## How to use this workbook

"So that" clauses are the objectives already agreed. They are not new benefits.

## Backlog scope

Decision: the local-copy upgrade. Source boundary: the assignment, the pitch, #160, and #161. Stories do not file GitHub issues and do not claim the beads ids can be moved from this checkout.

## Story registry

| ID | Story | Owner | State |
|---|---|---|---|
| STORY-CONNECT | As the operator, I can point IntentMail at an IMAP host with a hostname, port, TLS, and the full address, so that this MXroute mailbox connects without a Google account. | Unassigned | not started |
| STORY-STORE | As the operator, I can keep the password in a SOPS source or a command and the mailbox file outside the repo, so that the secret and the mail are not in git. | Unassigned | not started |
| STORY-SYNC | As the operator, I can have INBOX and Sent copied incrementally without my mail being marked read, so that the local copy stays current and the mail app stays authoritative. | Unassigned | not started |
| STORY-SEARCH | As the agent, I can search the local index, so that a question does not wait on the mail server or paste the inbox into the model. | Unassigned | not started |
| STORY-FETCH | As the agent, I can open the messages that match, so that the model reads those bodies and not the rest. | Unassigned | not started |
| STORY-SURFACES | As the operator, I can open the CLI or Discord and see the same SQLite mail the agent searches, so that a missing login is an error rather than sample mail. | Unassigned | not started |
| STORY-SEND-GATE | As the operator, I am not offered send unless I explicitly enable it, and a send then names a draft I have confirmed, so that a message cannot cause an outbound mail. | Unassigned | not started. After the read-only copy. |
| STORY-EMBED | As the agent, I can rank by meaning on a local index, so that a paraphrase does not require a cloud preview of each hit. | Unassigned | blocked on STORY-SYNC |

## NFR, risk, and control links

| Risk ID | Cause | Consequence | Control | Owner |
|---|---|---|---|---|
| RISK-FULL-PASSWORD | STORY-CONNECT stores a real mailbox password | Full access if the process can write | CTRL-READONLY on the first slice | Jeremy Longshore |
| RISK-MOCK-MAIL | STORY-SURFACES is undone | Sample inbox | CTRL-NO-MOCK | Unassigned |
| RISK-ACCIDENTAL-SEND | STORY-SEND-GATE is skipped | Unconfirmed send | CTRL-SEND-ABSENT | Jeremy Longshore |
| RISK-CLOUD-PREVIEW | STORY-EMBED waits | Previews can leave the machine | Do not call the cloud ranker as the default | Jeremy Longshore |

## Acceptance and test links

| From ID | Relationship | To ID | Rationale |
|---|---|---|---|
| STORY-CONNECT | traces-to | AC-HOST | Login works |
| STORY-CONNECT | traces-to | AC-PRESETS | Named presets |
| STORY-STORE | traces-to | AC-SECRETS | Secret handling |
| STORY-SYNC | traces-to | AC-SYNC | UID sync |
| STORY-SEARCH | traces-to | AC-SEARCH | Local search |
| STORY-FETCH | traces-to | AC-FETCH | Body scope |
| STORY-SURFACES | traces-to | AC-SURFACES | Shared store |
| STORY-SEND-GATE | traces-to | AC-SEND-OFF | Default off |
| STORY-SEND-GATE | traces-to | AC-SEND-ON | Confirmed draft |
| STORY-EMBED | traces-to | AC-EMBED | Local rank |

## Dependencies and priority

| Story | Depends on | Why |
|---|---|---|
| STORY-SYNC | STORY-CONNECT | Nothing to sync without a login |
| STORY-SEARCH | STORY-SYNC | FTS is empty until rows exist |
| STORY-FETCH | STORY-SEARCH | Fetch follows a hit |
| STORY-STORE | STORY-CONNECT | Same account record |
| STORY-SURFACES | STORY-SYNC | Otherwise the shared store is still empty |
| STORY-SEND-GATE | STORY-SYNC | #160 finishes read-only first |
| STORY-EMBED | STORY-SYNC | #161 body says it depends on #160 |

Priority order is that dependency order. Must-have for the first slice: connect, store, sync, search, fetch, surfaces. Send gate and embeddings follow. Rationale: #160's checklist plus the honest gap about CLI and Discord.

## Review and maintenance

| Decision | Authority | State | Evidence | Date |
|---|---|---|---|---|
| Backlog matches the agreed upgrade | Jeremy Longshore | Draft | SRC-ASSIGNMENT | 2026-12-07 |
| Drop or split a story | Jeremy Longshore | not-started | None | Unknown |

Refresh when #160's checklist changes or a reviewer rejects read-only-first.

### Shared module: governance

Same table as the review section. No waiver.

## Evidence register

| Claim | State | Sources | Owner |
|---|---|---|---|
| Stories match the agreed behavior | provided | SRC-ASSIGNMENT, SRC-PITCH, SRC-GH-160, SRC-GH-161 | Jeremy Longshore |

## Traceability

| From ID | Relationship | To ID | Rationale |
|---|---|---|---|
| REQ-CONNECTOR | traces-to | STORY-CONNECT | Connector story |
| REQ-SECRETS | traces-to | STORY-STORE | Secret story |
| REQ-SURFACES | traces-to | STORY-SURFACES | Shared store |
| REQ-EMBED | traces-to | STORY-EMBED | Follow-on |
| STORY-CONNECT | traces-to | TASK-CONNECTOR | Work item |
| STORY-SYNC | traces-to | TASK-SYNC | Work item |

## Human review

- **Required:** Yes
- **Status:** Not started
- **Reviewers:** Unassigned
- **Approval evidence:** Unknown.
