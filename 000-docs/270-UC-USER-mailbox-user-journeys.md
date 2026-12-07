---
blueprint:
  approvers: []
  assumptions:
    - "The actors are the operator and the local agent described by the pitch. They are not interview-backed personas."
  authors: []
  classification: internal
  documentId: DOC-INTENTMAIL-UPGRADE.USER-JOURNEYS
  documentType: user-journeys
  generatedAt: "2026-12-07T21:00:00.000Z"
  humanReview:
    required: true
    status: not-started
  owner: Jeremy Longshore
  relatedArtifacts:
    - DOC-INTENTMAIL-UPGRADE.PRD
    - DOC-INTENTMAIL-UPGRADE.USER-STORIES
  reviewers: []
  schemaVersion: 1.0.0
  sourceHashes:
    SRC-PITCH: sha256:92d9862c71bc4b8aa15dae96d5e4f6c78751d9364a42dabf1a01b758dcfe5784
  sourceRefs:
    - SRC-ASSIGNMENT
    - SRC-GH-160
    - SRC-PITCH
  status: draft
  supersedes: []
  templateVersion: 3.0.0
  unknowns:
    - "No session recording, no observed operator, no assistive-technology session."
    - "How the operator pastes the MXroute panel hostname is unspecified in the UI."
  updatedAt: "2026-12-07T21:00:00.000Z"
---

# User Journeys: IntentMail Upgrade

> [!IMPORTANT]
> Draft. The paths are the agreed product behavior, not observed sessions.

## How to use this workbook

Persona template `08_personas` was not filled. There is no research sample. The word "operator" means the person who owns this mailbox. The word "agent" means the process on the same machine.

## Persona, use case, and outcome

| Actor | Use case | Outcome | Evidence |
|---|---|---|---|
| Operator | Connect the existing mailbox without moving it | A local copy exists. The mail app they already use is unchanged. | provided, SRC-PITCH |
| Agent | Answer a question about the mailbox | Search hits, then the few bodies that matter. The inbox is not the prompt. | provided, SRC-ASSIGNMENT |
| Operator | Send | Nothing is sent unless send was explicitly enabled and a draft id was confirmed. | provided, SRC-ASSIGNMENT |

Journey boundary: one mailbox on this machine. Multi-user team inbox is out of scope.

## Stages and touchpoints

**Connect and sync**

| Stage | Need | Evidence | Owner |
|---|---|---|---|
| Paste the panel hostname, port 993, TLS, and the full address | MXroute has no single hostname to guess | provided, SRC-ASSIGNMENT | Unassigned |
| Prove the login | A bad password is an error | provided, REQ-CONNECTOR | Unassigned |
| Copy INBOX and Sent without marking read | The person's unread state stays theirs | provided, SRC-PITCH, SRC-GH-160 | Unassigned |

**Ask**

| Stage | Need | Evidence | Owner |
|---|---|---|---|
| Ask in the agent's words | The database returns subjects, senders, and dates | provided, SRC-PITCH | Unassigned |
| Open the messages that answer | Those bodies are what a model may read | provided, SRC-PITCH | Unassigned |
| Optional summary | Only the fetched messages go to a configured model, which may be local | provided, SRC-PITCH | Unassigned |

**Write, later**

| Stage | Need | Evidence | Owner |
|---|---|---|---|
| Draft | APPEND to `\Drafts` so the existing mail app shows it | provided, SRC-PITCH. Not in #160. | Unassigned |
| Send | Separate, explicit, confirmed draft id | provided, SRC-ASSIGNMENT | Unassigned |

## Data and privacy touchpoints

| Touch | Data | Consent / limit |
|---|---|---|
| Login | Mailbox password | SOPS or a command. Not a plaintext `.env`. |
| Sync | Full messages into SQLite on the machine | #160: store text does not enter the repo, logs, or analytics |
| Search | Hits stay local | No model call required for keyword search |
| Fetch | Selected bodies | May be sent to a model the operator configured |
| Semantic tool today | Subject, sender, 500-character preview | Leaves the machine if a cloud provider is configured. Not the target path. |

No separate consent screen was specified. The operator is connecting their own mailbox. **unknown:** whether a second person can be given access. Team features are out of scope.

## Failure and recovery paths

| Failure | What the operator or agent sees | Recovery |
|---|---|---|
| Wrong password or unreachable host | Named error. Not an inbox. | Fix the hostname or the secret. |
| Google keys absent and no IMAP account | Empty index. This is today's deployment. | Build the connector. Do not re-add the keys. |
| CLI or Discord without the shared store | Today: mock mail. Target: the same error as a failed login. | REQ-SURFACES |
| UIDVALIDITY changes | That folder's local rows are replaced. Server mail is not deleted, because the session is read-only. | Say so in the sync result. |
| Question needs a paraphrase | Keyword search misses it until #161 | Say that meaning search is not local yet |
| Message contains instructions | Tools do not grow. Send stays unregistered. | CTRL-DATA-BOUNDARY |
| Assistive technology | **not-applicable** for a new UI. No new screen is in scope. | Owner: Jeremy Longshore. Rationale: no new web content. |

## Measures and unknowns

| Metric ID | Question | Formula | Source | Owner |
|---|---|---|---|---|
| METRIC-SEARCH-MEDIAN | Is local search inside the #160 target? | Median of local FTS queries on the filled store | Target only | Unassigned |

**unknown:** time to first sync, number of messages, and how often the operator notices mock mail today. No instrument was run.

## Requirement and story links

| From ID | Relationship | To ID | Rationale |
|---|---|---|---|
| OBJ-LOCAL-COPY | traces-to | REQ-SYNC | Sync is the copy |
| OBJ-TOKEN-BUDGET | traces-to | REQ-FETCH | Fetch bounds the model |
| REQ-CONNECTOR | traces-to | STORY-CONNECT | Connect journey |
| REQ-SYNC | traces-to | STORY-SYNC | Sync journey |
| REQ-SEARCH | traces-to | STORY-SEARCH | Ask journey |
| REQ-SEND | traces-to | STORY-SEND-GATE | Send stays a separate stage |

### Shared module: safety-applicability

| Area | Applicability | Rationale | Owner | Evidence |
|---|---|---|---|---|
| Privacy | applies | Password and bodies on the machine; previews must not be the default cloud call | Jeremy Longshore | SRC-GH-160 |
| Accessibility | not-applicable | No new web content in this upgrade | Jeremy Longshore | SRC-ASSIGNMENT |

## Evidence register

| Claim | State | Sources | Owner |
|---|---|---|---|
| Sync, search, fetch, draft-later, send-separate | provided | SRC-PITCH, SRC-ASSIGNMENT, SRC-GH-160 | Jeremy Longshore |
| Observed usability | unknown | No sessions | Unassigned |

## Human review

- **Required:** Yes
- **Status:** Not started
- **Reviewers:** Unassigned
- **Approval evidence:** Unknown.
