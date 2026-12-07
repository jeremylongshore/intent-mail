---
blueprint:
  approvers: []
  assumptions:
    - "CI can run Dovecot in Docker. That capability was not demonstrated in this pass."
  authors: []
  classification: internal
  documentId: DOC-INTENTMAIL-UPGRADE.TEST-PLAN
  documentType: test-plan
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
    SRC-COMP: sha256:27a3ca7fd6de686eb87ef3f362b596a2f45ffce09736802d131815fa26263b80
    SRC-DIVE: sha256:356c485628e5d0a79924d6ed496434754550ca639c264ff2e93c7b020f92e7f5
  sourceRefs:
    - SRC-ASSIGNMENT
    - SRC-COMP
    - SRC-DIVE
    - SRC-GH-160
    - SRC-GH-161
  status: draft
  supersedes: []
  templateVersion: 3.0.0
  unknowns:
    - "No test in this plan has been executed."
    - "Dovecot image tag, fixture corpus, and median-sample size are undecided."
    - "No MXroute account will be used in CI. A live check is an operator action and has no procedure here."
  updatedAt: "2026-12-07T21:00:00.000Z"
---

# Test Plan: IntentMail Upgrade

> [!IMPORTANT]
> Draft. Aligned with the section shape of template `17_test_plan` version 3.0.0. Not a claim of conformance to ISO/IEC/IEEE 29119. Actual results are "not run."

## How to use this workbook

Do not mark a requirement met from this file. A later run fills the actual-result column and points at a log that contains no message body and no password.

## Scope and objectives

Test basis: the acceptance criteria and #160 / #161. In scope: login, presets, UID sync, read-only fetch, local FTS, fetch scope, shared surfaces, secret handling, send absent, and later the local embedding eval.

Exclusions: live MXroute, live Gmail, OAuth browser flows, load tests against a production mailbox, accessibility of new screens (none), team inbox, POP, Proton cryptography, and a measured token-savings study. The existing 235-case suite, as counted by the deep dive, does not cover the IMAP connector, send, Discord, or the TUI. This plan adds the missing connector proof. It does not claim the current suite fails or passes; CI status was green on the deep dive's commit and was not re-run here.

## Strategy and allocation rationale

Risk, not a fixed pyramid, drives the allocation.

| Risk or requirement | Test | Why this level |
|---|---|---|
| RISK-EMPTY-INDEX, REQ-CONNECTOR | Dovecot integration | The bug is a missing protocol client. Unit tests of parsers are not enough. |
| RISK-UID-RESET | Fixture that changes UIDVALIDITY | Data-loss surprise is folder-scoped |
| CTRL-READONLY | Assert the server Seen flag | A mocked flag can hide a STORE |
| REQ-SEARCH | FTS timing on a local fixture | The target is local latency, not server SEARCH |
| RISK-MOCK-MAIL | CLI and Discord startup with a down server | The defect is the fallback |
| RISK-ACCIDENTAL-SEND | Tool registry with the flag off | The control is absence of the tool |
| REQ-EMBED | Checked-in eval, after sync | #161 names the eval. It cannot run on an empty store. |
| imapflow status false | Fixture returns false | #176's type failure. The new client must not assume an object. |

No live mailbox and no secrets in CI. The research note cites Mailspring's use of Dovecot, Cyrus, and a hostile fake as a precedent, not as a requirement to copy every server.

## Test registry

| ID | Environment | Data | Expected | Actual |
|---|---|---|---|---|
| TEST-DOVECOT | CI, Dovecot in Docker, no network mailbox | Fixture account, known password only inside the test runner | Login succeeds. Wrong password is a named error. IMAP backend row is stored. Proton preset rejects a non-loopback host. `status: false` does not throw. | not run |
| TEST-UID | Same | Two syncs, then a UIDVALIDITY change | Second sync adds only new UIDs. Validity change replaces that folder's rows. | not run |
| TEST-PEEK | Same | Unread messages | After sync, `\Seen` is unchanged on the server. Session is EXAMINE. | not run |
| TEST-FTS | Local SQLite fixture | Seeded subjects and bodies | Query hits FTS and does not open IMAP. Median is recorded. Pass against 500 ms is not claimed until the number exists. | not run |
| TEST-FETCH-SCOPE | Fixture | A two-message fetch | Payload has those bodies only. | not run |
| TEST-NO-MOCK | CLI and Discord startup against a closed port | None | Error. No sample message. Web API and MCP read the same rows when the store is seeded. | not run |
| TEST-NO-SECRETS | Repo scan of the test output and a config fixture | Fake password | Password and bodies absent from logs and from the git tree. Store path is outside the repo. Expected config has no GMAIL_* or GCP_*. | not run |
| TEST-SEND-ABSENT | Process with flags | A draft row when the on-flag is tested | Flag off: tool missing, no SMTP. Flag on: call without a confirmed draft id does not submit. | not run |
| TEST-EMBED-LOCAL | After TASK-SYNC | Eval set named by the implementer, checked in, with no real mailbox export | Local model only. Target message in top 10 without its exact words. Size and time per 1,000 messages recorded. | not run. Blocked. |

Limitation: TEST-FTS on a small fixture can pass a median that a full mailbox would miss. The #160 measurement is against the filled store and is an operator measurement, not a CI claim. Both numbers should be kept. Neither exists yet.

## Safety and quality coverage

| Area | Applicability | Rationale | Owner | Evidence |
|---|---|---|---|---|
| Security | applies | TEST-PEEK, TEST-NO-SECRETS, TEST-SEND-ABSENT | Jeremy Longshore | SRC-GH-160 |
| Privacy | applies | Logs must not contain bodies. TEST-NO-SECRETS. | Jeremy Longshore | SRC-GH-160 |
| Accessibility | not-applicable | No new web content under test | Jeremy Longshore | SRC-ASSIGNMENT |
| Resilience | applies | TEST-UID and the closed-port case in TEST-NO-MOCK | Unassigned | REQ-SYNC |

AI: TEST-EMBED-LOCAL is the TEVV stand-in for ranking, and it is not evidence until it runs. Summaries of fetched mail have no eval in this plan. **unknown:** how summary quality will be judged.

## Entry, exit, and suspension criteria

**Entry.** PRD ids stable enough to name in the test. Dovecot fixture builds. No production password in the runner.

**Exit for the #160 slice.** TEST-DOVECOT, TEST-UID, TEST-PEEK, TEST-FTS (median recorded, target not faked), TEST-FETCH-SCOPE, TEST-NO-MOCK, and TEST-NO-SECRETS have actual results. Send tests are not required to call #160 done, because send is out of that issue. They are required before any send flag defaults to on.

**Exit for #161.** TEST-EMBED-LOCAL has an actual result, and the default search path does not call the cloud ranker.

**Suspend.** A test logs a message body or a password. A test is pointed at live MXroute. The UIDVALIDITY fixture deletes server mail. Those are stop conditions, not waivers.

## Execution, defects, and approval

| From ID | Relationship | To ID | Rationale |
|---|---|---|---|
| AC-HOST | traces-to | TEST-DOVECOT | Login proof |
| AC-SYNC | traces-to | TEST-UID | Watermark |
| AC-SYNC | traces-to | TEST-PEEK | Read-only |
| AC-SEARCH | traces-to | TEST-FTS | Local search |
| AC-FETCH | traces-to | TEST-FETCH-SCOPE | Body scope |
| AC-SURFACES | traces-to | TEST-NO-MOCK | No mock |
| AC-SECRETS | traces-to | TEST-NO-SECRETS | Secrets |
| AC-SEND-OFF | traces-to | TEST-SEND-ABSENT | Default |
| AC-SEND-ON | traces-to | TEST-SEND-ABSENT | Confirmed draft |
| AC-EMBED | traces-to | TEST-EMBED-LOCAL | #161 |
| TASK-ACCOUNT-TYPE | traces-to | TEST-DOVECOT | IMAP row |
| CTRL-READONLY | traces-to | TEST-PEEK | Control |
| CTRL-SEND-ABSENT | traces-to | TEST-SEND-ABSENT | Control |
| CTRL-NO-GOOGLE | traces-to | TEST-NO-SECRETS | Control |

Defects: none filed by this plan. Existing known gaps (mock connector, hard-coded `deletedFromProvider: false`, cloud ranking prompt) are risks in the register, not new defect tickets.

Approval of a release is not this document. There is no release candidate. **decision:** whether these tests are sufficient to build. **authority:** Jeremy Longshore. **state:** not-started. **evidence:** none. **date:** unknown.

### Shared module: risk-controls

| Risk ID | Cause | Consequence | Control | Owner |
|---|---|---|---|---|
| RISK-MOCK-MAIL | Fallback left in place | False inbox | TEST-NO-MOCK | Unassigned |
| RISK-ACCIDENTAL-SEND | Send registered in the #160 slice | Mail leaves | TEST-SEND-ABSENT before the flag can default on | Jeremy Longshore |
| RISK-CLOUD-PREVIEW | Eval never written | Cloud prompt remains the meaning search | TEST-EMBED-LOCAL | Jeremy Longshore |

## Evidence register

| Claim | State | Sources | Owner |
|---|---|---|---|
| #160 and #161 acceptance targets | provided | SRC-GH-160, SRC-GH-161 | Jeremy Longshore |
| Current suite does not cover the IMAP connector | provided | SRC-DIVE | Jeremy Longshore |
| Any actual result | unknown | Not run | Unassigned |

## Human review

- **Required:** Yes
- **Status:** Not started
- **Reviewers:** Unassigned
- **Approval evidence:** Unknown. A written plan is not a passing run.
