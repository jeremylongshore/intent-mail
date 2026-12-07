---
blueprint:
  approvers: []
  assumptions:
    - "Jeremy Longshore is the decision owner. The assignment states the upgrade was already agreed with him."
    - "This deployment's mailbox is MXroute. The panel hostname, IMAP 993, SMTP 465, and the full address as username are the connection facts used here."
    - "Repository facts from the 7 Dec 2026 deep dive still describe main at 11afaf169be931194323ba7dc484ec376fac3a36. Spot checks in this pass confirmed the provider check, the Gmail-only IMAP host, the semantic ranking prompt, the router chain, and the absence of src/connectors/imap."
  authors: []
  classification: internal
  documentId: DOC-INTENTMAIL-UPGRADE.PROJECT-BRIEF
  documentType: project-brief
  generatedAt: "2026-12-07T21:00:00.000Z"
  humanReview:
    required: true
    status: not-started
  owner: Jeremy Longshore
  relatedArtifacts:
    - DOC-INTENTMAIL-UPGRADE.PRD
    - DOC-INTENTMAIL-UPGRADE.ARCHITECTURE-DECISION-RECORD
    - https://github.com/jeremylongshore/intent-mail/issues/160
    - https://github.com/jeremylongshore/intent-mail/issues/161
  reviewers: []
  schemaVersion: 1.0.0
  sourceHashes:
    SRC-CLAUDE: sha256:08fbb93afed66948260fd3bfc964775958dcb047a5300e1f8738cb2a69926179
    SRC-COMP: sha256:27a3ca7fd6de686eb87ef3f362b596a2f45ffce09736802d131815fa26263b80
    SRC-DIVE: sha256:356c485628e5d0a79924d6ed496434754550ca639c264ff2e93c7b020f92e7f5
    SRC-IMAP-PLAN: sha256:f86c9575728679d9b8792218320e24d1d4810d5b724642798e7b5933925138db
    SRC-IMAP-TS: sha256:2aac2baad53ca0677a90444bb55099d135f99e021ae8705dc00b47bef3fce8f6
    SRC-PITCH: sha256:92d9862c71bc4b8aa15dae96d5e4f6c78751d9364a42dabf1a01b758dcfe5784
    SRC-PREF: sha256:187a8c9454fe0d34db93d0356b84ef86b52e3966fb4bd16d50d2f31ed1a14e6a
    SRC-SCHEMA: sha256:63dffae08c5b7d4f33bd7bb1d68e7d86a791b7831330cd482ebce012ebf10838
  sourceRefs:
    - SRC-ASSIGNMENT
    - SRC-CLAUDE
    - SRC-COMP
    - SRC-DIVE
    - SRC-GH-160
    - SRC-GH-161
    - SRC-IMAP-PLAN
    - SRC-IMAP-TS
    - SRC-PITCH
    - SRC-SCHEMA
    - SRC-PREF
  status: draft
  supersedes: []
  templateVersion: 3.0.0
  unknowns:
    - "No measured token total, mailbox size, or search latency exists for this mailbox. The pitch's token illustration is an illustration."
    - "SOPS path and the secret command are not in the sources read for this suite."
    - "This draft has no human approval."
  updatedAt: "2026-12-07T21:00:00.000Z"
---

# Project Brief: IntentMail Upgrade

> [!IMPORTANT]
> Draft for human review. Unknowns remain unknown. Illustrations are not evidence. Generation does not approve this brief.

## How to use this workbook

1. Treat each evidence state as the claim's status: provided, verified, derived, assumed, unknown, or not-applicable.
2. Resolve the conflicts in the decision section before implementation treats either side as dropped.
3. Approval is a human record. This file does not create one.

## Project context

| Field | Value | Evidence state |
|---|---|---|
| Project | IntentMail Upgrade | provided |
| Description | Keep a private copy of the mailbox on the machine where the agent runs. The agent searches that copy and fetches only the messages that answer the question. | provided |
| Scope | standard | derived |
| Audience | The operator of this deployment and the people implementing GitHub #160 and #161 | provided |
| Project type | Upgrade of the shipped local mail agent, package 0.5.1 | provided |
| Technology constraints | SQLite and FTS5 stay. GMAIL_* and GCP_* stay unset. IMAP host, port, and TLS are configuration. | provided |

### Evidence

- **provided:** The upgrade was agreed with Jeremy: local copy, search that copy, fetch only the answering messages, any IMAP host including MXroute, send off unless explicitly enabled and only by a confirmed draft id, Google keys stay removed. (sources: SRC-ASSIGNMENT, SRC-PREF, SRC-PITCH)
- **provided:** v0.5.1 already has SQLite, FTS5, MCP, rules, and token encryption. It has no generic IMAP connector. Semantic search still builds a prompt from subject, sender, and a short preview. CLI and Discord do not read the SQLite store. (sources: SRC-ASSIGNMENT, SRC-DIVE, SRC-PITCH)
- **verified:** `accounts.provider` allows only `gmail` and `outlook`. The only IMAP client uses `imap.gmail.com`. `src/connectors/` contains Gmail and Outlook, not a generic IMAP connector. (sources: SRC-SCHEMA, SRC-IMAP-TS, SRC-DIVE)
- **provided:** GitHub #160 is the connector and is unblocked. #161 is local embeddings and its body says it waits on #160. (sources: SRC-GH-160, SRC-GH-161, SRC-DIVE)

### Assumptions

- **assumed:** Jeremy Longshore is the decision owner. The assignment states the upgrade was already agreed with him.
- **assumed:** This deployment's mailbox is MXroute, using the panel hostname, IMAP 993, SMTP 465, and the full address as the username.
- **assumed:** Spot checks on 7 Dec 2026 are enough to treat the deep dive's connector findings as still true. A full re-audit was not run.

### Known unknowns

- **unknown:** No measured token total, mailbox size, or search latency for this mailbox.
- **unknown:** Where the SOPS file lives, and which command prints the mailbox password.
- **unknown:** No reviewer has accepted this brief.

## Problem and context

Record the evidence-backed opportunity.

IntentMail is the local index and the tool the agent calls. The mail host stays the mail host. The person keeps the mail app they already use. The model reads the few messages that answer a question. It does not read the mailbox.

**provided:** v0.5.0's release report, as quoted by the pitch, says tokens are encrypted at rest and the mailbox never leaves the user's machine. The FAQ says IntentMail does not replace the mail host. (sources: SRC-PITCH)

**verified:** With Google disarmed, that store has nothing feeding it from this mailbox. CLAUDE.md says `GMAIL_*` and `GCP_*` were removed on 9 Aug 2026 after the MXroute cutover on 31 Jul 2026, and that those keys must not be re-added. The code does not read `SMTP_*`. (sources: SRC-CLAUDE, SRC-DIVE)

**claim:** The mailbox most people on this deployment would connect is not connected. **state:** provided. **source:** SRC-PITCH, SRC-GH-160. **owner:** Jeremy Longshore.

## Options and decision status

Compare credible choices. No option is marked approved by this draft.

| Option | What it would mean | Evidence state |
|---|---|---|
| Agreed upgrade | Generic IMAP into the existing SQLite store. Search locally. Fetch bodies on demand. Send absent unless explicitly enabled. | provided (SRC-ASSIGNMENT) |
| Live IMAP SEARCH as the product | The December 2025 connector plan's search criterion. The agent asks the server every time. | provided (SRC-IMAP-PLAN). Rejected by the pitch: search runs on the local copy. |
| Re-enable Gmail or Vertex | Would fill or rank mail by turning Google back on. | provided (SRC-CLAUDE). Out of scope for this deployment. |
| Move or forward the mailbox | Forward into Gmail, or become a mail host. | provided (SRC-PITCH, SRC-COMP). Out of scope. |

**decision:** Which option to build. **authority:** Jeremy Longshore. **state:** The assignment says the first option is already agreed. This workbook is still `draft` until a person records approval. **evidence:** SRC-ASSIGNMENT. **date:** Agreement date was not given; the assignment was received 7 Dec 2026.

## Objectives, outcomes, and scope

Define boundaries and measures.

| ID | Outcome | Evidence state |
|---|---|---|
| OBJ-LOCAL-COPY | A private copy of the mailbox on the machine where the agent runs. | provided |
| OBJ-TOKEN-BUDGET | The model is handed the messages that answer the question, not the inbox. | provided |
| OBJ-ANY-IMAP | The same connector opens MXroute, Fastmail, generic IMAP, optional Gmail and Outlook presets, and Proton only through local Bridge. | provided |
| OBJ-SEND-GATE | Send stays off unless explicitly enabled, and then only by a confirmed draft id. | provided |

In scope: GitHub #160 (any-host IMAP, read-only incremental INBOX and Sent, private store, local MCP search) and, after that, #161 (local embeddings fused with FTS5). Also the agreed send gate, which #160 itself does not build.

Out of scope for the first slice: team inbox, hosting mail, Proton cryptography, POP3, live IMAP SEARCH as the primary index, Gmail Pub/Sub, and re-adding Google keys. JMAP is a later fast path onto the same rows, not the first connector.

### Shared module: metrics

Define measures with formulas, lineage, interpretation, and ownership.

| Metric ID | Question | Formula | Source | Owner |
|---|---|---|---|---|
| METRIC-SEARCH-MEDIAN | Is local search inside #160's target once rows exist? | Median latency of local FTS queries against the filled store | #160 names the target. No measurement exists. | Unassigned |
| METRIC-TOKEN-ILLUSTRATION | How many tokens does a morning of mail cost if pasted into the model? | Not defined | The pitch says the hundred-thousand-token figure is an illustration | Unassigned |

## Benefits, costs, and confidence

Label estimates and their method.

**provided:** The sync spends no model tokens. A later question is a database search, then the bodies of the messages that matter. (sources: SRC-PITCH)

**derived:** The cost of the upgrade is engineering on the connector, the shared store, and later the embedding index. **kind:** inference. **method:** The deep dive shows those pieces missing or split. **confidence:** 0.8. No hour estimate is copied from the December 2025 plan. Those hours assumed a Gmail-app-password fallback and a search design this upgrade does not use.

**unknown:** Dollar cost, mailbox size, and token savings on this mailbox. No method was supplied.

## Stakeholders and governance

Name decision ownership.

| Decision | Authority | State | Evidence | Date |
|---|---|---|---|---|
| Adopt the local-copy upgrade | Jeremy Longshore | Agreed in the assignment; this document is unapproved | SRC-ASSIGNMENT | 2026-12-07 |
| Keep GMAIL_* and GCP_* unset | Jeremy Longshore | In force for this deployment | SRC-CLAUDE | 2026-08-09 |
| Build #160 before #161 | Jeremy Longshore, via the issue text | Open issues; #161 body states the dependency | SRC-GH-160, SRC-GH-161 | 2026-10-24 |
| Approve this brief | Unassigned reviewer | not-started | None | Unknown |

## Risks and requested decision

Surface dependencies, assumptions, and authority.

| Risk ID | Cause | Consequence | Control | Owner |
|---|---|---|---|---|
| RISK-EMPTY-INDEX | No generic connector, Google keys removed | The agent has no local mail to search | CTRL-READONLY plus TASK-CONNECTOR | Jeremy Longshore |
| RISK-ACCIDENTAL-SEND | A send tool registered by default | Mail leaves the mailbox without a confirmed draft | CTRL-SEND-ABSENT | Jeremy Longshore |
| RISK-MOCK-MAIL | CLI and Discord fall through to sample mail | The product looks connected when it is not | CTRL-NO-MOCK | Unassigned |
| RISK-CLOUD-PREVIEW | Semantic ranking prompt includes subject, sender, and up to 500 characters | Message text leaves the machine when a cloud key is set | TASK-EMBED; until then do not treat that tool as local search | Jeremy Longshore |

Conflicts that must stay visible:

1. The December 2025 plan's success line "Search works via IMAP" is not this upgrade. Search runs on the local copy. The plan's connector shape (custom host, UID validity, app password) still informs #160.
2. #160 says the connector never writes (`EXAMINE`, `BODY.PEEK`). The pitch describes a draft in the Drafts folder, and the assignment allows send only after an explicit enable and a confirmed draft id. Both stand: #160 is read-only. Drafts and send are a later slice, and send stays off inside that slice until the separate enable.
3. The December 2025 security baseline's cloud secret manager is not this deployment. #160's SOPS source and mode 600/700 are the control. `GMAIL_*` and `GCP_*` stay absent.
4. The canonical mail model sketches Postgres full-text SQL. The shipped store is SQLite FTS5. This upgrade keeps SQLite and maps rows toward the canonical message shape.

**Requested decision already recorded by the assignment:** build the local copy and the any-host connector, search that copy, and keep send off. **This file still needs a reviewer** before anyone treats the prose as an approved brief.

## Evidence register

| Claim | State | Sources | Owner |
|---|---|---|---|
| Local copy, local search, fetch on demand, any IMAP host, gated send, Google keys stay off | provided | SRC-ASSIGNMENT, SRC-PITCH, SRC-PREF | Jeremy Longshore |
| v0.5.1 has the store, FTS5, MCP, rules, and encryption, and no generic IMAP connector | provided | SRC-ASSIGNMENT, SRC-DIVE | Jeremy Longshore |
| Provider check is gmail or outlook; IMAP host is imap.gmail.com | verified | SRC-SCHEMA, SRC-IMAP-TS | Jeremy Longshore |
| #160 is the connector; #161 waits on it | provided | SRC-GH-160, SRC-GH-161 | Jeremy Longshore |
| Token and latency savings on this mailbox | unknown | No measurement | Unassigned |

## Traceability

| From ID | Relationship | To ID | Rationale |
|---|---|---|---|
| OBJ-LOCAL-COPY | traces-to | REQ-SYNC | The copy is the sync |
| OBJ-ANY-IMAP | traces-to | REQ-CONNECTOR | Any host is the connector |
| OBJ-SEND-GATE | traces-to | REQ-SEND | Send is a separate, confirmed step |
| OBJ-SEND-GATE | traces-to | RISK-ACCIDENTAL-SEND | The gate exists because send is dangerous |
| REQ-CONNECTOR | traces-to | ADR-IMAP-PRIMARY | IMAP is the primary path for this deployment |

## Human review

- **Required:** Yes
- **Status:** Not started
- **Reviewers:** Unassigned
- **Approval evidence:** Unknown. This draft does not grant approval.
