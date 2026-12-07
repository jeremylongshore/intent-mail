---
blueprint:
  approvers: []
  assumptions:
    - "No numeric risk method was supplied. This register does not invent scores."
  authors: []
  classification: internal
  documentId: DOC-INTENTMAIL-UPGRADE.RISK-REGISTER
  documentType: risk-register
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
    SRC-COMMIT-DEL: sha256:8cf0dc43997ebbb9c502d58cab59e59c9844165fd579ce5873bf4cc87a64a18b
    SRC-COMP: sha256:27a3ca7fd6de686eb87ef3f362b596a2f45ffce09736802d131815fa26263b80
    SRC-CONNECTOR: sha256:fc292b5720433682b2c5ab0bd02c80924c593a7de0b031e36007203216e6a487
    SRC-DIVE: sha256:356c485628e5d0a79924d6ed496434754550ca639c264ff2e93c7b020f92e7f5
    SRC-PITCH: sha256:92d9862c71bc4b8aa15dae96d5e4f6c78751d9364a42dabf1a01b758dcfe5784
    SRC-SEMANTIC: sha256:aa3c02122cfc2da0b2d2b1b558485f3c3efb9752ee84ba1ead194e33de113e7f
  sourceRefs:
    - SRC-ASSIGNMENT
    - SRC-COMMIT-DEL
    - SRC-COMP
    - SRC-CONNECTOR
    - SRC-DIVE
    - SRC-GH-160
    - SRC-PITCH
    - SRC-SEMANTIC
  status: draft
  supersedes: []
  templateVersion: 3.0.0
  unknowns:
    - "Appetite is inferred from the assignment, not from a signed tolerance statement."
    - "No residual measurement. Controls are mostly unbuilt."
    - "No acceptance signature."
  updatedAt: "2026-12-07T21:00:00.000Z"
---

# Risk Register: IntentMail Upgrade

> [!IMPORTANT]
> Draft. Aligned with template `13_risk_register` version 3.0.0. "Aligned with" ISO 31000 and NIST CSF 2.0 is not a certification. No score in this file is a calculation.

## How to use this workbook

Treat qualitative words (exposed, reduced, open) as labels. They are not a scoring method.

## Method and appetite

**Method.** No scoring formula, scale, or workshop result was supplied. Each row states cause, event, and consequence from the sources. **derived** judgment of whether a control exists is marked as inference, confidence 0.7, method "compare the control to the code the deep dive and the spot checks describe."

**Appetite, inferred.** The assignment forbids handing the model the inbox, forbids send unless explicitly enabled, and forbids restoring Google keys. Those three are outside appetite. **state:** derived. **rationale:** the assignment states them as agreed constraints, not as a risk-appetite document. **owner:** Jeremy Longshore.

**Tolerance.** Unknown. No loss threshold, mailbox-size cap, or latency error budget was set. The 500 ms figure is a search target in #160, not a risk tolerance.

## Risk registry

| Risk ID | Cause | Event | Consequence | Owner | State |
|---|---|---|---|---|---|
| RISK-EMPTY-INDEX | Generic IMAP was never added, and Google keys were removed | Sync has no account | The agent cannot search this mailbox | Jeremy Longshore | open |
| RISK-FULL-PASSWORD | MXroute has no app password for IMAP | The process holds the mailbox password | Any write-capable bug is full mailbox access | Jeremy Longshore | open |
| RISK-PROMPT-INJECTION | Message bodies are untrusted | A fetched body tells the model to send, delete, or change tools | The model may attempt a tool the process still exposes | Jeremy Longshore | open |
| RISK-ACCIDENTAL-SEND | Send is a normal mail feature | Send is registered by default | Mail goes out without a confirmed draft | Jeremy Longshore | open until the flag design exists |
| RISK-CLOUD-PREVIEW | `buildRankingPrompt` includes From, Subject, and up to 500 characters | A configured cloud provider receives that prompt | Message text leaves the machine on a "semantic" search | Jeremy Longshore | open |
| RISK-MOCK-MAIL | `MockEmailConnector` is the fallback | CLI or Discord is opened with no real login | Sample mail is shown as if it were the mailbox | Unassigned | open |
| RISK-UID-RESET | Server changes UIDVALIDITY | Local rows for that folder are deleted and refetched | Looks like data loss if the UI does not say the server copy was not deleted | Unassigned | accepted behavior, unexplained to the operator |
| RISK-DELETE-LIE | `deletedFromProvider` is always false | A caller treats the flag as done, or a later patch returns true without a server reply | The audit claims a provider delete that did not happen | Unassigned | open |
| RISK-ENUM-DRIFT | Database check allows only gmail and outlook | An IMAP account insert fails, or rules accept a provider the database rejects | The connector cannot be saved | Unassigned | open |
| RISK-SCOPE-CREEP | Nearby products have team inbox, hosting, or Proton crypto | Those get built before the mailbox copy | The honest gap stays | Jeremy Longshore | open as a planning risk |

## Controls and evidence

| Control ID | Objective | Implementation state | Test evidence |
|---|---|---|---|
| CTRL-READONLY | #160 uses EXAMINE and BODY.PEEK and does not write | Not built | TEST-PEEK not run |
| CTRL-SEND-ABSENT | Send tool omitted unless a second flag is on | Not built for the any-host path | TEST-SEND-ABSENT not run |
| CTRL-SECRET-STORE | SOPS or command; file outside the repo; modes 700 and 600; no store text in logs | Token encryption exists. SOPS path does not. | TEST-NO-SECRETS not run |
| CTRL-NO-MOCK | Down or missing login is an error on every surface | Mock fallback still in `email-connector.ts` | TEST-NO-MOCK not run |
| CTRL-DATA-BOUNDARY | Tool list is process configuration. Hidden HTML stripped before a model sees a body. | Proposed in the competitor research. Strip is not an agreed bullet in the assignment. Not built. | No strip test until accepted |
| CTRL-NO-GOOGLE | Do not set GMAIL_* or GCP_* | In force for this deployment as documented | No remote config audit in this suite |

## Residual exposure and treatment

No residual score. Qualitative reading, **derived**, method "control not operating means exposure remains," confidence 0.6:

| Risk ID | Treatment | Residual, in words | Against appetite |
|---|---|---|---|
| RISK-EMPTY-INDEX | Build TASK-CONNECTOR | Exposed until sync writes rows | The empty index is the gap the upgrade exists to close |
| RISK-FULL-PASSWORD | CTRL-READONLY until writes are explicit | Exposed, because the password is still full access. Read-only reduces what the process will do. | Accepted only with the read-only control. Not formally accepted. |
| RISK-PROMPT-INJECTION | CTRL-DATA-BOUNDARY and CTRL-SEND-ABSENT | Exposed while send exists as a tool or HTML is passed through | Outside appetite if a message can send |
| RISK-ACCIDENTAL-SEND | CTRL-SEND-ABSENT, then draft id plus confirmation | Open | Outside appetite |
| RISK-CLOUD-PREVIEW | Do not use the cloud ranker as the default. TASK-EMBED later. | Exposed whenever a cloud key is configured and the tool is called | Conflicts with the privacy objective |
| RISK-MOCK-MAIL | CTRL-NO-MOCK | Exposed on CLI and Discord today | Conflicts with the honest gap |
| RISK-UID-RESET | Document the refetch in the sync result | Local rows will still drop. That is the treatment, not a failure. | Inside appetite if the operator is told |
| RISK-DELETE-LIE | Keep returning false until REQ-AUDIT is built. Then store the server reply. | The current false is honest and easy to misread | Inside appetite only while the tool text says deletion is not implemented |
| RISK-ENUM-DRIFT | TASK-ACCOUNT-TYPE | Exposed | Blocks the connector |
| RISK-SCOPE-CREEP | The out-of-scope list in the PRD | Open as a planning risk | No numeric tolerance |

## Triggers and review

| Risk ID | Trigger to reread | Review |
|---|---|---|
| RISK-EMPTY-INDEX | First successful MXroute sync | When #160's sync task closes |
| RISK-CLOUD-PREVIEW | Any change to `mail_semantic_search` or the router chain | Before a cloud key is added |
| RISK-ACCIDENTAL-SEND | Any registration of a send tool | Before the write slice |
| RISK-MOCK-MAIL | Any change to CLI or Discord startup | When surfaces share SQLite |
| All | Unknown calendar | No review date was set. Next review is the human review of this draft. |

## Acceptance and related records

| Decision | Authority | State | Evidence | Date |
|---|---|---|---|---|
| Accept residual of RISK-FULL-PASSWORD under read-only | Jeremy Longshore | Not accepted. The control is the proposal. | SRC-GH-160 | Unknown |
| Accept this register | Unassigned | not-started | None | Unknown |

No waiver. No expiry. Compensating control for the password is the read-only process, and it is not built.

### Shared module: actions

| Action ID | Owner | State | Due condition | Closure evidence |
|---|---|---|---|---|
| TASK-CONNECTOR | Unassigned | not started | #160 host work | TEST-DOVECOT |
| TASK-SYNC | Unassigned | not started | After the client connects | TEST-UID, TEST-PEEK |
| TASK-EMBED | Unassigned | blocked on #160 | #161 | TEST-EMBED-LOCAL |
| TASK-SEND-GATE | Unassigned | not started, after read-only | Write slice | TEST-SEND-ABSENT |

## Evidence register

| Claim | State | Sources | Owner |
|---|---|---|---|
| Mock fallback, hard-coded deletion false, 500-character ranking prompt | verified | SRC-CONNECTOR, SRC-COMMIT-DEL, SRC-SEMANTIC | Jeremy Longshore |
| Password is full mailbox access on MXroute; no app-password factor | provided | SRC-COMP | Jeremy Longshore |
| #160 read-only and no store text in logs | provided | SRC-GH-160 | Jeremy Longshore |

## Traceability

| From ID | Relationship | To ID | Rationale |
|---|---|---|---|
| OBJ-SEND-GATE | traces-to | RISK-ACCIDENTAL-SEND | Send is the risk the gate addresses |
| RISK-EMPTY-INDEX | traces-to | TASK-CONNECTOR | Treatment |
| RISK-CLOUD-PREVIEW | traces-to | TASK-EMBED | Treatment |
| RISK-DELETE-LIE | traces-to | TASK-HONEST-DELETE | Treatment |
| RISK-ENUM-DRIFT | traces-to | TASK-ACCOUNT-TYPE | Treatment |
| RISK-MOCK-MAIL | traces-to | CTRL-NO-MOCK | Control |
| RISK-FULL-PASSWORD | traces-to | CTRL-SECRET-STORE | Control |
| CTRL-NO-MOCK | traces-to | TEST-NO-MOCK | Evidence |
| CTRL-SECRET-STORE | traces-to | TEST-NO-SECRETS | Evidence |

## Human review

- **Required:** Yes
- **Status:** Not started
- **Reviewers:** Unassigned
- **Approval evidence:** Unknown. No risk is formally accepted.
