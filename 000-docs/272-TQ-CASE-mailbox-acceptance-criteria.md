---
blueprint:
  approvers: []
  assumptions:
    - "Criteria describe observable behavior. They are not test results."
  authors: []
  classification: internal
  documentId: DOC-INTENTMAIL-UPGRADE.ACCEPTANCE-CRITERIA
  documentType: acceptance-criteria
  generatedAt: "2026-12-07T21:00:00.000Z"
  humanReview:
    required: true
    status: not-started
  owner: Jeremy Longshore
  relatedArtifacts:
    - DOC-INTENTMAIL-UPGRADE.PRD
    - DOC-INTENTMAIL-UPGRADE.TEST-PLAN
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
    - "Draft-id format for AC-SEND-ON is unknown."
    - "No criterion has been executed."
  updatedAt: "2026-12-07T21:00:00.000Z"
---

# Acceptance Criteria: IntentMail Upgrade

> [!IMPORTANT]
> Draft. Each criterion is a condition to observe later. None has been met by this document.

## How to use this workbook

Given / when / then is the observable contract. The test plan names the harness. A green test is still required before a criterion is called met.

## Applicability

Applies to the IntentMail upgrade in the PRD, on a generic IMAP server in CI and, when an operator chooses, on MXroute. Does not apply to Gmail OAuth for this deployment. Does not apply to team inbox, POP, or Proton cryptography.

## Criterion registry

| ID | Given | When | Then |
|---|---|---|---|
| AC-HOST | Host, port, TLS, and the full address | Login is attempted | Success stores an account. Wrong password and unreachable host return named errors and store nothing. |
| AC-PRESETS | The preset list | A preset is selected | MXroute asks for the panel hostname, port 993, SMTP 465, and the full address. Fastmail and generic IMAP are presets. Gmail and Outlook are optional presets. Proton is loopback Bridge only and refuses a non-loopback host. |
| AC-SYNC | A mailbox with mail in INBOX and Sent | Sync runs twice, then UIDVALIDITY changes | New mail appears locally. The second sync does not set `\Seen` on the server. A validity change replaces that folder's local rows and refetches. |
| AC-SEARCH | Rows in SQLite | The agent searches | The answer comes from FTS5 and does not require IMAP SEARCH. A body never stored may fall back to the server. Median under 500 ms is the #160 target to measure, not a result to claim. |
| AC-FETCH | A search hit list | The agent opens two messages | The model-facing payload contains those bodies and does not contain the rest of the folder. |
| AC-SURFACES | The same account | MCP, CLI, Discord, and the local web API list mail | They show the same SQLite rows. If the server is down, each surface errors. None shows mock mail. |
| AC-SECRETS | A configured account | Logs, the repo, and CI are inspected | The password is not in `.env` or the repo. The store file is outside the repo at mode 600 under a mode 700 directory. `GMAIL_*` and `GCP_*` are unset in this deployment's expected config. Message bodies are absent from logs. |
| AC-SEND-OFF | Send flag off | The tool list is read and a send is attempted | No send tool is registered. No SMTP submission occurs. |
| AC-SEND-ON | Send flag on, and a draft exists | Send is called | The call requires that draft id and a recorded confirmation of recipients, subject, and body. A string inside a message does not enable the tool. The id's namespace is unknown until decided. |
| AC-EMBED | #160 has written rows | A query that does not use the message's exact words | A local index, not a cloud preview, returns that message in the top 10 on the checked-in eval. Index size and embed time per 1,000 messages are recorded. Blocked until sync exists. |

## Negative, edge, and abuse cases

| Case | Expected |
|---|---|
| Panel password used instead of the mailbox password | Login error. The research note says those passwords differ. |
| POP3 offered by the host | Not used. |
| Message HTML is hidden text with instructions to send | Send stays unavailable. Tool list unchanged. Strip of hidden HTML is proposed (CTRL-DATA-BOUNDARY) and is not a pass condition until that control is accepted. |
| `deleteFromProvider: true` on the current tool | Result stays `deletedFromProvider: false` until REQ-AUDIT is implemented. The tool must not claim a server delete. |
| imapflow `status()` returns `false` | The client handles it. This is the type error in the Gmail-only file that #176 surfaces. The replacement client owns it. |
| UIDVALIDITY change | Local folder replaced. Server mail not deleted. |

## Security, privacy, and accessibility

| Area | Applicability | Rationale | Owner | Evidence |
|---|---|---|---|---|
| Security | applies | AC-HOST, AC-SECRETS, AC-SEND-OFF | Jeremy Longshore | SRC-GH-160 |
| Privacy | applies | AC-FETCH, AC-SECRETS, AC-EMBED | Jeremy Longshore | SRC-ASSIGNMENT |
| Accessibility | not-applicable | No new web content. Criteria are protocol and store behavior. | Jeremy Longshore | SRC-ASSIGNMENT |

## Verification evidence

| ID | How it is proven | Actual result |
|---|---|---|
| AC-HOST | TEST-DOVECOT | not run |
| AC-PRESETS | TEST-DOVECOT preset fixture, including a non-loopback Proton rejection | not run |
| AC-SYNC | TEST-UID, TEST-PEEK | not run |
| AC-SEARCH | TEST-FTS | not run |
| AC-FETCH | TEST-FETCH-SCOPE | not run |
| AC-SURFACES | TEST-NO-MOCK | not run |
| AC-SECRETS | TEST-NO-SECRETS | not run |
| AC-SEND-OFF, AC-SEND-ON | TEST-SEND-ABSENT | not run |
| AC-EMBED | TEST-EMBED-LOCAL | not run, and blocked |

## Requirement, story, and test links

| From ID | Relationship | To ID | Rationale |
|---|---|---|---|
| AC-HOST | traces-to | TASK-CONNECTOR | Implementation |
| AC-HOST | traces-to | TEST-DOVECOT | Proof |
| AC-SYNC | traces-to | TASK-SYNC | Implementation |
| AC-SYNC | traces-to | TEST-UID | Proof |
| AC-SYNC | traces-to | TEST-PEEK | Proof |
| AC-SEARCH | traces-to | TASK-MCP-SEARCH | Implementation |
| AC-SEARCH | traces-to | TEST-FTS | Proof |
| AC-FETCH | traces-to | TASK-FETCH | Implementation |
| AC-FETCH | traces-to | TEST-FETCH-SCOPE | Proof |
| AC-SURFACES | traces-to | TASK-SURFACES | Implementation |
| AC-SURFACES | traces-to | TEST-NO-MOCK | Proof |
| AC-SECRETS | traces-to | TASK-STORE | Implementation |
| AC-SECRETS | traces-to | TEST-NO-SECRETS | Proof |
| AC-SEND-OFF | traces-to | TASK-SEND-GATE | Implementation |
| AC-SEND-OFF | traces-to | TEST-SEND-ABSENT | Proof |
| AC-EMBED | traces-to | TASK-EMBED | Implementation |
| AC-EMBED | traces-to | TEST-EMBED-LOCAL | Proof |
| STORY-CONNECT | traces-to | AC-HOST | Story link |
| REQ-SEARCH | traces-to | AC-SEARCH | Requirement link |

## Evidence register

| Claim | State | Sources | Owner |
|---|---|---|---|
| Criteria restate #160, #161, and the assignment | provided | SRC-GH-160, SRC-GH-161, SRC-ASSIGNMENT, SRC-PITCH | Jeremy Longshore |
| Any criterion met | unknown | No execution | Unassigned |

## Human review

- **Required:** Yes
- **Status:** Not started
- **Reviewers:** Unassigned
- **Approval evidence:** Unknown.
