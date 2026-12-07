---
blueprint:
  approvers: []
  assumptions:
    - "The deep dive's surface table still matches the tree except where this pass re-read the cited files."
  authors: []
  classification: internal
  documentId: DOC-INTENTMAIL-UPGRADE.ARCHITECTURE-DESCRIPTION
  documentType: architecture-description
  generatedAt: "2026-12-07T21:00:00.000Z"
  humanReview:
    required: true
    status: not-started
  owner: Jeremy Longshore
  relatedArtifacts:
    - DOC-INTENTMAIL-UPGRADE.PRD
    - DOC-INTENTMAIL-UPGRADE.ARCHITECTURE-DECISION-RECORD
  reviewers: []
  schemaVersion: 1.0.0
  sourceHashes:
    SRC-CANON: sha256:9283b7379d5db5c26ff7f7b1a7ed3cf919ec6fd15c930ad3613f7d50db79b6f2
    SRC-CLAUDE: sha256:08fbb93afed66948260fd3bfc964775958dcb047a5300e1f8738cb2a69926179
    SRC-COMP: sha256:27a3ca7fd6de686eb87ef3f362b596a2f45ffce09736802d131815fa26263b80
    SRC-DIVE: sha256:356c485628e5d0a79924d6ed496434754550ca639c264ff2e93c7b020f92e7f5
    SRC-IMAP-TS: sha256:2aac2baad53ca0677a90444bb55099d135f99e021ae8705dc00b47bef3fce8f6
    SRC-PITCH: sha256:92d9862c71bc4b8aa15dae96d5e4f6c78751d9364a42dabf1a01b758dcfe5784
    SRC-ROUTER: sha256:b8acce6a0f788f38a64212ce99c3bcfb03eaada87f79c4b67272bc2c40614e44
    SRC-SCHEMA: sha256:63dffae08c5b7d4f33bd7bb1d68e7d86a791b7831330cd482ebce012ebf10838
  sourceRefs:
    - SRC-ASSIGNMENT
    - SRC-CANON
    - SRC-CLAUDE
    - SRC-COMP
    - SRC-DIVE
    - SRC-GH-160
    - SRC-GH-161
    - SRC-IMAP-TS
    - SRC-PITCH
    - SRC-ROUTER
    - SRC-SCHEMA
  status: draft
  supersedes: []
  templateVersion: 3.0.0
  unknowns:
    - "Runtime mailbox size, sync duration, and FTS latency are unmeasured."
    - "No deployment diagram of the operator's host was supplied."
  updatedAt: "2026-12-07T21:00:00.000Z"
---

# Architecture Description: IntentMail Upgrade

> [!IMPORTANT]
> Draft. Aligned with template `06_architecture` version 3.0.0 and with the viewpoint checklist in ISO/IEC/IEEE 42010:2022. This is not a conformance claim. The C4 names below are a textual inventory, not a certified model.

## How to use this workbook

Read the decisions in `267-AT-ADEC-local-mailbox-decision.md` before treating a box in the diagram as chosen. Boxes marked "to build" do not exist in v0.5.1.

## Stakeholders and concerns

System of interest: IntentMail on the operator's machine, plus the mailbox it copies. The mail host is outside the system and remains the source of truth.

| Stakeholder | Concerns |
|---|---|
| Operator | Mail stays at the current host. The archive IntentMail keeps is on this machine. Send does not happen by surprise. |
| Agent on that machine | Search returns a few hits. Fetch returns bodies. The inbox is not the prompt. |
| Mail host (MXroute for this deployment) | The session is read-only during #160. Credentials are the real mailbox password. |
| Package maintainer | Gmail and Outlook stay available to other users behind env gates. This deployment does not configure them. |

## Requirements and constraints

| Requirement ID | Statement | Evidence state | Verification |
|---|---|---|---|
| REQ-CONNECTOR | Host, port, and TLS are arguments | provided | TEST-DOVECOT |
| REQ-SYNC | UIDVALIDITY, EXAMINE, BODY.PEEK, INBOX and Sent | provided | TEST-UID, TEST-PEEK |
| REQ-SEARCH | Local FTS5 is primary | provided | TEST-FTS |
| REQ-FETCH | Model sees fetched bodies only | provided | TEST-FETCH-SCOPE |
| REQ-SURFACES | One SQLite store for MCP, CLI, Discord, and web | derived | TEST-NO-MOCK |
| REQ-SEND | Send unregistered unless enabled; then draft id plus confirmation | provided | TEST-SEND-ABSENT |
| REQ-SECRETS | SOPS or command, modes 600/700, no Google keys | provided | TEST-NO-SECRETS |
| REQ-CANON | One row shape, SQLite stays | derived | TASK-ACCOUNT-TYPE |
| REQ-EMBED | Local embeddings after the copy exists | provided | TEST-EMBED-LOCAL |

**verified:** Today the database cannot store `provider = 'imap'`, and the IMAP client has no host argument. (sources: SRC-SCHEMA, SRC-IMAP-TS)

## Viewpoints and models

| Viewpoint | Concern | Model kind |
|---|---|---|
| Context | What sits on the machine versus at the host versus at a model vendor | Textual context inventory |
| Container | Processes and the database | Textual container inventory |
| Sync | How a message becomes a row | Sequence in prose |
| Permission | Which tools exist | Flag list |

No separate deployment view was drawn. The host layout of this machine was not supplied.

## Components, interfaces, and flows

```
Mail host (IMAP 993 / SMTP 465)
        |  EXAMINE + BODY.PEEK  (write path absent until a later slice)
        v
IMAP connector (to build) ---- SMTP client (to build, unregistered unless send is enabled)
        |
        v
SQLite + FTS5 (exists) ---- local vector index (to build, #161)
        |
        +-- MCP and web API (exist; read SQLite)
        +-- CLI and Discord (exist; today do not read SQLite)
        +-- Rules engine (exists; local audit)
        |
        v
Model, only for a fetched body or an opted-in rank
```

| Node | Responsibility | State |
|---|---|---|
| Mail host | Source of truth. MXroute for this deployment. | External |
| IMAP connector | Login, folder special-use, UID sync, parse into the canonical message fields | To build. `src/connectors/imap` is absent. `src/agents/imap-connector.ts` is Gmail-only. |
| SMTP client | Submission on 465 or STARTTLS, only when send is enabled | To build. Not part of #160. |
| SQLite + FTS5 | The copy. Keyword search. | Exists. Empty for this mailbox. |
| Vector index | Meaning search, fused with FTS | #161, blocked on sync |
| MCP | Agent tools over local stdio | Exists. 45 tools registered, per the deep dive. |
| Web API | Localhost reader of the same functions | Exists. Not the missing connector. |
| CLI and Discord | Operator and chat surfaces | Exist. They use the agent connector and can serve mock mail. |
| Rules | Dry-run, audit, rollback on local rows | Exists. Server reply is not yet the audit record. |
| Router | Optional model calls | Exists. Vertex only if a GCP project env is set. Then Groq, then Cerebras, then NoOp. The comment names Ollama; the code does not add it. |

Relationships: connector writes rows; surfaces read rows; the model is not on the sync path. Correspondences: folder special-use (`\Drafts`, `\Sent`, and the rest of RFC 6154) maps to the canonical Label types. Inconsistencies: the canonical design doc's SQL is Postgres; the running store is SQLite; three provider enums disagree; the router comment disagrees with the router code.

Sync flow, from #160 and the pitch:

1. Take the password from SOPS or a command.
2. Open the mailbox read-only.
3. For INBOX and Sent, compare UIDVALIDITY. On change, drop that folder's local rows and refetch.
4. Fetch UIDs above the watermark with BODY.PEEK.
5. Store the canonical fields. Do not mark the server message seen.
6. Answer search from FTS. Fetch bodies only for the hits the agent opens.

## Trust boundaries and failure modes

| Boundary | What crosses | What must not cross |
|---|---|---|
| Machine / mail host | Credentials, read-only fetch, and later an explicit draft or send | A sync that sets `\Seen`. A password in the git repo. |
| Machine / model vendor | Bodies the agent fetched, and only if a model call is made | The mailbox, the FTS index, and the default ranking prompt |
| Agent / tool process | Tool calls | A message that adds tools or enables send |

| Area | Applicability | Rationale | Owner | Evidence |
|---|---|---|---|---|
| Security | applies | Full mailbox password | Jeremy Longshore | SRC-GH-160 |
| Privacy | applies | Personal mail on disk; #160 forbids store text in logs, the repo, and analytics | Jeremy Longshore | SRC-GH-160 |
| Accessibility | not-applicable | No new web content | Jeremy Longshore | SRC-ASSIGNMENT |
| Resilience | applies | UIDVALIDITY refetch; down server is an error | Unassigned | REQ-SYNC |

Failure modes: bad password; UIDVALIDITY reset; server omits a body; semantic tool still ships a preview if a cloud key exists; CLI shows mock mail; `deletedFromProvider` stays false even if a caller passes the flag.

### Shared module: risk-controls

| Risk ID | Cause | Consequence | Control | Owner |
|---|---|---|---|---|
| RISK-FULL-PASSWORD | IMAP password is the mailbox password | Compromise is full access | CTRL-READONLY, CTRL-SECRET-STORE | Jeremy Longshore |
| RISK-MOCK-MAIL | Second connector stack | False inbox | CTRL-NO-MOCK | Unassigned |
| RISK-CLOUD-PREVIEW | Ranking prompt | Text leaves the machine | TASK-EMBED | Jeremy Longshore |

### Shared module: operations

| Service | Owner | Signal | Response | Recovery evidence |
|---|---|---|---|---|
| Local MCP and SQLite | Operator of this machine | Process up, row count after sync | Restart the local process. There is no cloud deploy for this product. | Unknown. No exercise record. |
| IMAP sync | Unassigned | Last UID and last error per folder | Surface the error. Do not fall back to mock mail. | Unknown. TEST-DOVECOT is specified, not run. |

### Shared module: governance

| Decision | Authority | State | Evidence | Date |
|---|---|---|---|---|
| ADR-LOCAL-SEARCH through ADR-ROW-SHAPE | Jeremy Longshore | Draft | `267-AT-ADEC-local-mailbox-decision.md` | 2026-12-07 |
| Approve this description | Unassigned | not-started | None | Unknown |

## Decisions, validation, and evolution

| From ID | Relationship | To ID | Rationale |
|---|---|---|---|
| REQ-CONNECTOR | traces-to | ADR-IMAP-PRIMARY | Primary path |
| REQ-SEARCH | traces-to | ADR-LOCAL-SEARCH | Local index |
| REQ-SYNC | traces-to | ADR-READONLY-FIRST | Read-only sync |
| ADR-IMAP-PRIMARY | traces-to | TASK-CONNECTOR | Implementation |
| ADR-LOCAL-SEARCH | traces-to | TASK-MCP-SEARCH | MCP search |
| CTRL-READONLY | traces-to | TEST-PEEK | Validation |

Evolution after #160, in the competitor research's order, not as current scope: gated writes, then #161, then RFC 6154 before name guessing, then JMAP onto the same tables, then IDLE on one mailbox, then rules that store the server reply. Gmail's label extension and Microsoft Graph stay presets for package users who complete OAuth. This deployment leaves them off.

## Evidence register

| Claim | State | Sources | Owner |
|---|---|---|---|
| Four surfaces, only MCP and web read SQLite today | provided | SRC-DIVE | Jeremy Longshore |
| Connector gap and Google disarm | verified | SRC-CLAUDE, SRC-SCHEMA, SRC-IMAP-TS | Jeremy Longshore |
| Target architecture | derived | SRC-PITCH, SRC-GH-160, SRC-COMP | Jeremy Longshore |

## Traceability

| From ID | Relationship | To ID | Rationale |
|---|---|---|---|
| OBJ-LOCAL-COPY | traces-to | REQ-SYNC | Copy comes from sync |
| OBJ-ANY-IMAP | traces-to | REQ-CONNECTOR | Host is configuration |
| REQ-FETCH | traces-to | STORY-FETCH | Fetch is the token boundary |

## Human review

- **Required:** Yes
- **Status:** Not started
- **Reviewers:** Unassigned
- **Approval evidence:** Unknown.
