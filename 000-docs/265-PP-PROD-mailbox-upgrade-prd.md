---
blueprint:
  approvers: []
  assumptions:
    - "Jeremy Longshore is the decision owner. The assignment states the upgrade was already agreed with him."
    - "This deployment's mailbox is MXroute: panel hostname, IMAP 993, SMTP 465, username is the full address."
    - "Spot checks on 7 Dec 2026 match the deep dive for the connector gap, the semantic ranking prompt, and the router chain."
  authors: []
  classification: internal
  documentId: DOC-INTENTMAIL-UPGRADE.PRD
  documentType: prd
  generatedAt: "2026-12-07T21:00:00.000Z"
  humanReview:
    required: true
    status: not-started
  owner: Jeremy Longshore
  relatedArtifacts:
    - DOC-INTENTMAIL-UPGRADE.PROJECT-BRIEF
    - DOC-INTENTMAIL-UPGRADE.ARCHITECTURE-DESCRIPTION
    - DOC-INTENTMAIL-UPGRADE.TASK-PLAN
    - DOC-INTENTMAIL-UPGRADE.RISK-REGISTER
    - https://github.com/jeremylongshore/intent-mail/issues/160
    - https://github.com/jeremylongshore/intent-mail/issues/161
  reviewers: []
  schemaVersion: 1.0.0
  sourceHashes:
    SRC-CANON: sha256:9283b7379d5db5c26ff7f7b1a7ed3cf919ec6fd15c930ad3613f7d50db79b6f2
    SRC-CLAUDE: sha256:08fbb93afed66948260fd3bfc964775958dcb047a5300e1f8738cb2a69926179
    SRC-COMMIT-DEL: sha256:8cf0dc43997ebbb9c502d58cab59e59c9844165fd579ce5873bf4cc87a64a18b
    SRC-COMP: sha256:27a3ca7fd6de686eb87ef3f362b596a2f45ffce09736802d131815fa26263b80
    SRC-CONNECTOR: sha256:fc292b5720433682b2c5ab0bd02c80924c593a7de0b031e36007203216e6a487
    SRC-DIVE: sha256:356c485628e5d0a79924d6ed496434754550ca639c264ff2e93c7b020f92e7f5
    SRC-IMAP-PLAN: sha256:f86c9575728679d9b8792218320e24d1d4810d5b724642798e7b5933925138db
    SRC-IMAP-TS: sha256:2aac2baad53ca0677a90444bb55099d135f99e021ae8705dc00b47bef3fce8f6
    SRC-PITCH: sha256:92d9862c71bc4b8aa15dae96d5e4f6c78751d9364a42dabf1a01b758dcfe5784
    SRC-PREF: sha256:187a8c9454fe0d34db93d0356b84ef86b52e3966fb4bd16d50d2f31ed1a14e6a
    SRC-ROUTER: sha256:b8acce6a0f788f38a64212ce99c3bcfb03eaada87f79c4b67272bc2c40614e44
    SRC-SCHEMA: sha256:63dffae08c5b7d4f33bd7bb1d68e7d86a791b7831330cd482ebce012ebf10838
    SRC-SEMANTIC: sha256:aa3c02122cfc2da0b2d2b1b558485f3c3efb9752ee84ba1ead194e33de113e7f
    SRC-SYNC: sha256:be1a2c11d80f7b8cdc314fe6b7a8f74450ab6579f1a12f1ffad51e054394853f
  sourceRefs:
    - SRC-ASSIGNMENT
    - SRC-CANON
    - SRC-CLAUDE
    - SRC-COMMIT-DEL
    - SRC-COMP
    - SRC-CONNECTOR
    - SRC-DIVE
    - SRC-GH-160
    - SRC-GH-161
    - SRC-IMAP-PLAN
    - SRC-IMAP-TS
    - SRC-PITCH
    - SRC-PREF
    - SRC-ROUTER
    - SRC-SCHEMA
    - SRC-SEMANTIC
    - SRC-SYNC
  status: draft
  supersedes: []
  templateVersion: 3.0.0
  unknowns:
    - "Search median, token savings, and mailbox size are unmeasured."
    - "The draft-id namespace (local row versus IMAP UID) is unspecified."
    - "SOPS path and secret command are unspecified."
    - "No human approval of this PRD."
  updatedAt: "2026-12-07T21:00:00.000Z"
---

> **2026-12-07 supersession notice:** Scope update: the owner subsequently requested a complete multi-account competitive programme. Document 275 and Beads programme `intent-mail-3lb` govern expanded planning, including optional Gmail/Graph authorization. This earlier MXroute PRD remains a design input; it does not prohibit the newly requested research/backlog or enable accounts automatically. See [current research](275-RA-ANLY-private-mail-market-research.md).

# Product Requirements Document: IntentMail Upgrade

> [!IMPORTANT]
> Draft for human review. Aligned with the section shape of blueprint template `01_prd` version 3.0.0. This is not a claim of conformance to ISO/IEC/IEEE 29148:2018.

## How to use this workbook

1. This file is the ID registry. Other documents in this folder use the same IDs.
2. `verified` means this pass read the cited file. `provided` means a named source states it. `derived` means an inference from those sources.
3. A requirement is not implemented because it is written here.

## Project context

| Field | Value | Evidence state |
|---|---|---|
| Project | IntentMail Upgrade | provided |
| Description | Local mailbox copy on the agent machine. Search that copy. Fetch only the messages that answer the question. | provided |
| Scope | standard | derived |
| Audience | Operator of this deployment; implementers of #160 and #161 | provided |
| Project type | Upgrade of `@intentsolutionsio/intentmail` 0.5.1 | provided |
| Technology constraints | Existing SQLite FTS5, MCP, rules, AES-256-GCM tokens. No new Google keys. | provided |

### Evidence

- **provided:** Product goal is local mailbox search and fetch, so the agent queries the machine instead of handing the inbox to a model. (sources: SRC-PREF, SRC-PITCH, SRC-ASSIGNMENT)
- **verified:** Shipped gaps that the honest statement requires: provider check is `gmail` or `outlook`; IMAP host is hardcoded to `imap.gmail.com`; semantic ranking prompt includes From, Subject, and up to 500 characters of body or snippet; router comment names Ollama and the function never adds it, falling through to `NoOpProvider`; `deletedFromProvider` is hard-coded `false`; CLI connector falls through to `MockEmailConnector`. (sources: SRC-SCHEMA, SRC-IMAP-TS, SRC-SEMANTIC, SRC-ROUTER, SRC-COMMIT-DEL, SRC-CONNECTOR)
- **provided:** #160 checklist is any-host IMAP, incremental INBOX and Sent by UIDVALIDITY and last UID, read-only, store outside the repo at mode 600/700, MCP search aimed at a median under 500 ms, password from SOPS. #161 is a separate local index, local model only, incremental embed during sync, reciprocal rank fusion, and a recorded eval. It depends on #160. (sources: SRC-GH-160, SRC-GH-161)

### Assumptions

- **assumed:** MXroute connection facts in the assignment and the competitor research are the ones to implement: panel hostname, IMAP 993, SMTP 465, username is the full address. A panel password is not a mailbox password.
- **assumed:** Gmail and Outlook connectors stay in the package for external users, behind the existing environment gates, and this deployment does not configure them.

### Known unknowns

- **unknown:** No baseline latency or token measurement on this mailbox. The pitch's "hundred thousand tokens" line is an illustration, not a baseline.
- **unknown:** Which identifier a confirmed send must name.
- **unknown:** Beads `intent-mail-e23` through `e23.10` are named by the GitHub issues and are absent from this clone's `.beads/issues.jsonl`. This PRD does not claim they can be updated here.

## Context and evidence

Record the problem and source basis.

The mail host stays the mail host. IntentMail is the local index. An agent on the same machine searches that index and opens the few messages that answer the question. Sync copies mail, including sent mail, and does not mark it read. Rules sit on the same copy. Sending is a separate, explicit step.

What v0.5.1 already is, and is not:

| Already in 0.5.1 | Not in 0.5.1, for this mailbox |
|---|---|
| SQLite, FTS5, MCP on stdio, rules with dry-run, audit, and rollback against the local copy, token encryption | A connector for an arbitrary IMAP host |
| Gmail and Outlook login that can fill the database, keyword search of that database | Any sync while `GMAIL_*` and `GCP_*` stay removed, so the index for this deployment is empty |
| Local model option for a draft or summary that must not leave the machine | Local embeddings. Semantic ranking still builds a cloud prompt |
| Web API reading the same functions as MCP | CLI inbox and Discord reading that SQLite store |

`000-docs/` has no product requirements document. This file is that document for the upgrade. It lives in the project store. It does not change the git repository.

Source legend: SRC-PITCH local pitch; SRC-COMP competitor research; SRC-DIVE repository deep dive; SRC-PREF preferences; SRC-CLAUDE repo CLAUDE.md; SRC-IMAP-PLAN `000-docs/005-PP-PLAN-imap-smtp-connector.md`; SRC-CANON canonical mail model; SRC-SYNC sync and index strategy; SRC-GH-160 and SRC-GH-161 GitHub issues; code refs as hashed above.

## Objectives and users

Define outcomes, users, and stakeholders.

| ID | Statement | Evidence state | Owner |
|---|---|---|---|
| OBJ-LOCAL-COPY | The mailbox copy used by the agent lives on the machine where the agent runs. | provided | Jeremy Longshore |
| OBJ-TOKEN-BUDGET | The model reads fetched messages, not the mailbox. | provided | Jeremy Longshore |
| OBJ-ANY-IMAP | One connector serves any IMAP host, with MXroute as this deployment's target. | provided | Jeremy Longshore |
| OBJ-SEND-GATE | Send cannot run unless explicitly enabled, and then only for a confirmed draft id. | provided | Jeremy Longshore |

Users, from the sources, not from interviews:

- The operator, who already reads mail in their own app and keeps the mailbox at the current host.
- The agent process on that same machine, which calls the local MCP server.
- A package user on Gmail or Outlook, who is not this deployment. Their connectors stay env-gated.

No persona study exists. See the journey document for the two actors.

## Scope and applicability

Set boundaries, constraints, and exclusions.

**In scope now.** #160: configurable IMAP, read-only incremental sync of INBOX and Sent, private store file, local MCP search. The agreed presets. CLI, Discord, and the web API reading the same rows, because a mock inbox contradicts the honest gap. One account type plus a backend field.

**In scope after the copy exists.** #161 local embeddings. Draft `APPEND` to the `\Drafts` folder. Send as a separate tool, registered only when enabled, naming a confirmed draft id. Rule audit rows that store the server reply. `mail_commit_deletions` reporting a provider delete only after the server accepts it.

**Out of scope.** Re-adding `GMAIL_*` or `GCP_*`. Hosting mail or proxying passwords. Team inbox. Proton cryptography, Delta Chat, and POP3. Live `IMAP SEARCH` as the search feature. JMAP, IDLE, attachment text, and autoconfig, which the competitor research sequences after UID sync. Gmail Pub/Sub, DuckDB analytics, and a new web UI.

**Applicability.** Security and privacy apply: the mailbox is personal data, and #160 says nothing from the store enters the repository, logs, or analytics. Accessibility of new web content is **not-applicable**. **rationale:** this upgrade adds no new web content. The existing local web API must keep reading the store. **owner:** Jeremy Longshore. Resilience applies to UIDVALIDITY changes and to a down server. AI use applies to any summary of fetched messages and to today's semantic ranker.

## Requirements registry

Record stable, verifiable requirements.

| Requirement ID | Statement | Evidence state | Priority | Verification |
|---|---|---|---|---|
| REQ-CONNECTOR | IMAP host, port, and TLS are arguments. Login is tested before the account is saved. A wrong password or unreachable server is a named error. | provided | must | AC-HOST, TEST-DOVECOT |
| REQ-PRESETS | Presets are data: MXroute (panel hostname, 993, 465, full address), Fastmail, generic IMAP, Gmail and Outlook optional, Proton only as loopback Bridge. | provided | must | AC-PRESETS |
| REQ-SYNC | INBOX and Sent sync by UIDVALIDITY and highest UID. Open with EXAMINE. Fetch with BODY.PEEK. A sync does not mark mail read. A validity change refetches that folder. | provided | must | AC-SYNC, TEST-UID, TEST-PEEK |
| REQ-SEARCH | The agent searches the local FTS5 index. Live IMAP SEARCH is only the fallback for a body that was never stored. #160's target is a median under 500 ms. That target is not a measured result. | provided | must | AC-SEARCH, TEST-FTS |
| REQ-FETCH | After search, the agent fetches the messages it needs. Those bodies are the only mail the model reads for that question. | provided | must | AC-FETCH, TEST-FETCH-SCOPE |
| REQ-SURFACES | MCP, the CLI inbox, Discord, and the local web API read the same SQLite rows. A failed login is an error. It is not mock mail. | derived | must | AC-SURFACES, TEST-NO-MOCK |
| REQ-READONLY-FIRST | The #160 connector does not write to the mailbox. Draft APPEND is a later slice. | provided | must | TEST-PEEK |
| REQ-SEND | The send tool is absent unless explicitly enabled. When enabled, it submits only an existing draft id after the client has confirmed recipients, subject, and body. Message text cannot turn the tool on. | provided | must | AC-SEND-OFF, AC-SEND-ON, TEST-SEND-ABSENT |
| REQ-SECRETS | The mailbox password comes from a SOPS source or a command, never a plaintext `.env`. The store file lives outside the repository, directory mode 700, file mode 600. `GMAIL_*` and `GCP_*` stay unset for this deployment. | provided | must | AC-SECRETS, TEST-NO-SECRETS |
| REQ-CANON | Connectors map into one message row shaped toward the canonical Message (RFC 5322 ids, participants, bodies, flags, folder as label). Account storage uses one account type and a backend field. The database stays SQLite FTS5. | derived | must | TASK-ACCOUNT-TYPE |
| REQ-AUDIT | Once writes exist, a flag or folder change stores the protocol response. Rollback stores its own response, including a refusal. A provider delete is reported only after the server accepts it. | derived | should | TASK-HONEST-DELETE |
| REQ-EMBED | After #160, a separate local vector index is embedded during sync, fused with FTS5, with a checked-in eval. The default ranking path does not send subject, sender, and a preview to a cloud model. | provided | follow-on | AC-EMBED, TEST-EMBED-LOCAL |

`REQ-SURFACES` is derived from the pitch's honest gap and the competitor research's sequencing. It is not one of the four checkboxes in the #160 body. The #160 body does require MCP search of the local store.

`REQ-CANON` keeps the canonical entities and drops that document's Postgres `GIN` / `to_tsvector` DDL. `SRC-SYNC`'s libsql, Redis, and sub-10 ms query line are not adopted. Its "search latency under 500 ms" matches #160's target language and is still only a target.

`REQ-EMBED` cites #161, including that issue's mention of sqlite-vec, a SHA-pinned model, and reciprocal rank fusion. The 0.34 to 0.96 recall figures in that issue are a prior system named by the issue. They are not an IntentMail result and they are not this requirement's acceptance bar. The bar in the issue is: the message is in the top 10 for a query that does not use its exact words, plus recorded index size and embed time per 1,000 messages.

## Risks and safeguards

Link risks, controls, and applicability. Detail is in the risk register.

| Risk ID | Cause | Consequence | Control | Owner |
|---|---|---|---|---|
| RISK-EMPTY-INDEX | No generic connector while Google is disarmed | Agent searches an empty store | TASK-CONNECTOR | Jeremy Longshore |
| RISK-FULL-PASSWORD | MXroute IMAP uses the real mailbox password | A bug or prompt has full mailbox power | CTRL-READONLY, CTRL-SECRET-STORE | Jeremy Longshore |
| RISK-PROMPT-INJECTION | Fetched HTML or text contains instructions | The model tries to widen tools or send | CTRL-DATA-BOUNDARY, CTRL-SEND-ABSENT | Jeremy Longshore |
| RISK-ACCIDENTAL-SEND | Send registered by default | Mail is submitted without a confirmed draft | CTRL-SEND-ABSENT | Jeremy Longshore |
| RISK-CLOUD-PREVIEW | Semantic ranking prompt leaves the machine | Subject, sender, and a preview reach a cloud model | REQ-EMBED; cloud path stays opt-in | Jeremy Longshore |
| RISK-MOCK-MAIL | Mock connector on CLI and Discord | A down mailbox looks like an inbox | CTRL-NO-MOCK | Unassigned |
| RISK-UID-RESET | UIDVALIDITY change | That folder's local rows are replaced | REQ-SYNC states this on purpose | Unassigned |
| RISK-DELETE-LIE | `deletedFromProvider: false` always | Callers can misread a local delete as a server delete, or a future patch can claim a delete that did not happen | REQ-AUDIT | Unassigned |
| RISK-ENUM-DRIFT | Three provider lists | An IMAP account cannot be stored, or rules accept a provider the database rejects | REQ-CANON | Unassigned |

## Verification and governance

Define evidence, measures, review, and change.

| Decision | Authority | State | Evidence | Date |
|---|---|---|---|---|
| Requirements in this PRD | Jeremy Longshore | Draft, agreement stated in the assignment | SRC-ASSIGNMENT | 2026-12-07 |
| Do not re-add Google keys | Jeremy Longshore | In force | SRC-CLAUDE | 2026-08-09 |
| #161 waits on #160 | Issue author | Open | SRC-GH-161 | 2026-10-24 |
| Approve this PRD | Unassigned | not-started | None | Unknown |

Verification is the test plan. No test in that plan has been run for this upgrade. Waiver: none.

Change rule: a requirement ID is not reused for a different statement. Supersession is a new document that names this document ID.

### Shared module: control-evidence

| Control ID | Objective | Implementation state | Test evidence |
|---|---|---|---|
| CTRL-READONLY | #160 never writes. EXAMINE and BODY.PEEK. | Not built. Current client is Gmail IMAP and is off without an app password. | TEST-PEEK |
| CTRL-SEND-ABSENT | Send tool omitted unless a separate flag enables it. | Send path exists for Gmail and Outlook. It is not the any-host path, and this deployment has no mailbox connected. | TEST-SEND-ABSENT |
| CTRL-SECRET-STORE | Password from SOPS or a command. Store outside the repo, modes 700 and 600. No message bodies in logs or analytics. | Token encryption exists (migration v5, per the deep dive). SOPS layout and store location for MXroute are not built. | TEST-NO-SECRETS |
| CTRL-NO-MOCK | Failed login is an error on every surface. | CLI and Discord still construct `MockEmailConnector`. | TEST-NO-MOCK |
| CTRL-DATA-BOUNDARY | Message text is data. The tool list is fixed by process flags. Hidden HTML is stripped before a model sees a body. | The strip is specified by the competitor research and is not in the assignment's agreed bullets. State: proposed, not built. | TEST-FETCH-SCOPE covers "only fetched bodies." A strip test is not specified until the control is accepted. |
| CTRL-NO-GOOGLE | This deployment does not set `GMAIL_*` or `GCP_*`. | In force in the running instance as of the 9 Aug 2026 note. | TEST-NO-SECRETS checks the expected config, not a production host from this suite. |

### Shared module: safety-applicability

| Area | Applicability | Rationale | Owner | Evidence |
|---|---|---|---|---|
| Security | applies | Mailbox password is full access on MXroute. Store holds personal mail. | Jeremy Longshore | SRC-GH-160, SRC-COMP |
| Privacy | applies | #160: nothing from the store enters the repo, logs, or analytics. Fetched bodies may go to a configured model. | Jeremy Longshore | SRC-GH-160, SRC-PITCH |
| Accessibility | not-applicable | No new web content. Existing web UI is unchanged. | Jeremy Longshore | SRC-ASSIGNMENT |
| Resilience | applies | UIDVALIDITY refetch and a down server must be visible. | Unassigned | REQ-SYNC, REQ-SURFACES |
| AI | applies | Summaries use fetched messages only. Default ranking must not be the cloud preview prompt. Intended use is the operator's own mailbox. Precluded uses are inbox paste, auto-send, and re-arming Google. Human authority for send is the confirmed draft. Model name and version are whatever the operator configures. No TEVV evidence exists yet. | Jeremy Longshore | SRC-PREF, SRC-SEMANTIC, SRC-GH-161 |

### Shared module: traceability

| From ID | Relationship | To ID | Rationale |
|---|---|---|---|
| OBJ-LOCAL-COPY | traces-to | REQ-SYNC | The copy is produced by sync |
| OBJ-LOCAL-COPY | traces-to | REQ-SEARCH | The copy is what gets searched |
| OBJ-TOKEN-BUDGET | traces-to | REQ-FETCH | Fetch limits what the model reads |
| OBJ-TOKEN-BUDGET | traces-to | REQ-EMBED | Local ranking removes the cloud preview |
| OBJ-ANY-IMAP | traces-to | REQ-CONNECTOR | Any host is a connector argument |
| OBJ-ANY-IMAP | traces-to | REQ-PRESETS | Presets cover the named hosts |
| OBJ-SEND-GATE | traces-to | REQ-SEND | Send is gated |
| OBJ-SEND-GATE | traces-to | RISK-ACCIDENTAL-SEND | The gate treats send as a risk |
| REQ-CONNECTOR | traces-to | ADR-IMAP-PRIMARY | IMAP is primary here |
| REQ-CONNECTOR | traces-to | STORY-CONNECT | Story carries the connector |
| REQ-SEARCH | traces-to | ADR-LOCAL-SEARCH | Search is local |
| REQ-SYNC | traces-to | ADR-READONLY-FIRST | First sync does not write |
| REQ-SEND | traces-to | ADR-SEND-GATE | Send policy |
| REQ-SECRETS | traces-to | ADR-GOOGLE-OFF | Keys stay removed |
| REQ-CANON | traces-to | ADR-ROW-SHAPE | One row, one account type |
| REQ-SURFACES | traces-to | STORY-SURFACES | Shared store |
| REQ-EMBED | traces-to | STORY-EMBED | Follow-on story |
| REQ-FETCH | traces-to | STORY-FETCH | Fetch story |
| RISK-FULL-PASSWORD | traces-to | CTRL-SECRET-STORE | Secret handling |
| RISK-ACCIDENTAL-SEND | traces-to | CTRL-SEND-ABSENT | Tool absent by default |
| RISK-MOCK-MAIL | traces-to | CTRL-NO-MOCK | No mock inbox |
| RISK-PROMPT-INJECTION | traces-to | CTRL-DATA-BOUNDARY | Text is data |
| RISK-CLOUD-PREVIEW | traces-to | TASK-EMBED | Fix is local embeddings |
| CTRL-READONLY | traces-to | TEST-PEEK | Read-only proof |
| CTRL-SEND-ABSENT | traces-to | TEST-SEND-ABSENT | Send absent proof |
| CTRL-NO-MOCK | traces-to | TEST-NO-MOCK | Mock removed |

## Evidence register

| Claim | State | Sources | Owner |
|---|---|---|---|
| Agreed upgrade: local copy, local search, fetch, any IMAP, gated send, Google keys stay off | provided | SRC-ASSIGNMENT, SRC-PITCH, SRC-PREF | Jeremy Longshore |
| v0.5.1 store, FTS5, MCP, rules, encryption; no generic IMAP; CLI and Discord miss the store | provided | SRC-ASSIGNMENT, SRC-DIVE, SRC-PITCH | Jeremy Longshore |
| Code spot checks of schema, IMAP host, ranking prompt, router, deletions, mock | verified | SRC-SCHEMA, SRC-IMAP-TS, SRC-SEMANTIC, SRC-ROUTER, SRC-COMMIT-DEL, SRC-CONNECTOR | Jeremy Longshore |
| #160 and #161 text, including the 500 ms target and the embedding dependency | provided | SRC-GH-160, SRC-GH-161 | Jeremy Longshore |
| Canonical message shape; shipped SQL is not that document's Postgres DDL | provided | SRC-CANON, SRC-DIVE | Jeremy Longshore |
| Measured savings on this mailbox | unknown | None | Unassigned |

## Human review

- **Required:** Yes
- **Status:** Not started
- **Reviewers:** Unassigned
- **Approval evidence:** Unknown. This draft does not grant approval.
