---
blueprint:
  approvers: []
  assumptions:
    - "Vendor prices and feature claims are taken from the 7 Dec 2026 research note. This pass did not re-fetch vendor sites."
  authors: []
  classification: internal
  documentId: DOC-INTENTMAIL-UPGRADE.COMPETITOR-ANALYSIS
  documentType: competitor-analysis
  generatedAt: "2026-12-07T21:00:00.000Z"
  humanReview:
    required: true
    status: not-started
  owner: Jeremy Longshore
  relatedArtifacts:
    - /cursor/stores/bc-aed5940b-8875-4aff-b1bc-e49480707d6a/docs/competitor-research.md
    - DOC-INTENTMAIL-UPGRADE.PRD
  reviewers: []
  schemaVersion: 1.0.0
  sourceHashes:
    SRC-COMP: sha256:27a3ca7fd6de686eb87ef3f362b596a2f45ffce09736802d131815fa26263b80
    SRC-PITCH: sha256:92d9862c71bc4b8aa15dae96d5e4f6c78751d9364a42dabf1a01b758dcfe5784
  sourceRefs:
    - SRC-ASSIGNMENT
    - SRC-COMP
    - SRC-GH-160
    - SRC-PITCH
  status: draft
  supersedes: []
  templateVersion: 3.0.0
  unknowns:
    - "Market share, win rate, and revenue were not studied."
    - "Prices were not re-checked on 7 Dec 2026 afternoon beyond the research note."
  updatedAt: "2026-12-07T21:00:00.000Z"
---

> **2026-12-07 supersession notice:** Superseded market snapshot: use document 275 for the refreshed primary-source comparison. In particular, the November 26 Himalaya/Neverest release documents a shared local store and search, and multiple competitors document MCP. The combination-uniqueness claim below is historical and is not adopted. See [current research](275-RA-ANLY-private-mail-market-research.md).

# Competitor Analysis: IntentMail Upgrade

> [!IMPORTANT]
> Draft. Findings below are the research note's, dated 7 Dec 2026, America/Chicago. This workbook does not add vendors or prices.

## How to use this workbook

The full comparison table, source URLs, and the "what not to build" list stay in the research note. This file records the decision use of that note. Postyard's 21 Nov 2026 ranking is labeled there as Postyard's own article.

## Questions and category boundary

Question: what must a local agent mail tool do to open a mailbox the person already has, including MXroute, without a second copy in someone else's cloud?

Included: products and tools the research note checked, from Superhuman and Shortwave through Himalaya, local MCP servers, Fastmail, HEY, Proton Bridge, and Stalwart.

Excluded: a market-sizing study. Notion Mail's shutdown is cited by the research from Postyard's account; this pass did not confirm that date on Notion's site.

## Collection protocol

| Question | Method | Source | Confidence | Limitation |
|---|---|---|---|---|
| Who opens any IMAP host, and where does the mail then live? | Vendor docs and release notes fetched for the research note | SRC-COMP | The note's authors treated vendor pages as primary. This workbook did not repeat the fetches. | Second-hand for this document. Postyard is labeled when it is the only source. |
| What did IntentMail already ship? | Code review at commit 11afaf169be931194323ba7dc484ec376fac3a36 | SRC-COMP cites the deep dive | High for the gaps the PRD re-checked | Not repeated in full here |

Legal and ethical limit recorded by the research: public docs and the local tree. No mailbox was logged into for the comparison.

## Source register

| Claim | State | Source or next action | Owner |
|---|---|---|---|
| Research date and product facts are from vendor docs fetched that day | provided | SRC-COMP | Jeremy Longshore |
| One comparison article (Postyard, 21 Nov 2026) is used only where the note labels it | provided | SRC-COMP | Jeremy Longshore |
| Nobody in that map has all seven capabilities the note lists | provided | SRC-COMP | Jeremy Longshore |

## Comparable profiles

Unknown cells stay unknown. Prices are not copied here; the research note's table is the price source and was not re-audited.

| Product | Any IMAP host | Agent surface | Where the mail copy lives | Unknown in this pass |
|---|---|---|---|---|
| Superhuman, Shortwave, Gmail's own MCP | No | Hosted, Google or Microsoft | Their cloud | Current price |
| Spark | Yes | Local MCP, desktop must be running | Local index; matching messages still go to the model vendor | Whether custom-IMAP passwords are stored on Spark's servers. The note says a Postyard line claims that and Spark's AI FAQ does not. |
| Missive | Yes | Hosted MCP on paid plans | Missive's servers | Not re-fetched |
| HEY, Fastmail, Postyard | No for a foreign MXroute box. They are hosts. | Hosted MCP with separate send confirmation | Their host | Not re-fetched |
| Himalaya 3 | Yes | `himalaya mcp`, read-only unless write and send flags | No local FTS product. Offline store delegated to Neverest. | Not re-fetched |
| Thunderbird plus community MCP | Yes, in the client | Bolt-on MCP | Whatever Thunderbird has downloaded | Not re-fetched |
| your-mail-mcp, email-local-mcp | Yes | Local process | Mirror or live IMAP | Not re-fetched |
| IntentMail 0.5.1 | No generic IMAP | Local MCP, 45 tools | SQLite, empty for this mailbox | Measured latency |

## Normalized comparison

Labels: fact (in the research note), inference (this workbook).

**fact:** Three camps. Cloud clients on Google and Microsoft. Team inboxes that keep the canonical store on their side. Local protocol tools that already take a hostname and do not ship IntentMail's combination of FTS, rules audit, round-trip drafts, and a send tool that is absent by default.

**fact:** The research's seven-capability bar is host/port/TLS login, UID sync with EXAMINE and BODY.PEEK, search from the local copy, drafts in `\Drafts` with send separate, process-level permission flags, one row shape with IMAP as baseline, and an audit row that matches the server.

**inference:** IntentMail's upgrade is the attempt to assemble those seven on the store it already has. **method:** compare the note's bar to the PRD. **confidence:** 0.8. **sources:** SRC-COMP, SRC-PITCH.

**fact:** The note tells this project not to re-add Google keys, not to host mail, not to build the team inbox next, not to make live IMAP SEARCH the search feature, and not to implement Proton cryptography or POP3.

## Implications and monitoring

| Risk ID | Cause | Consequence | Control | Owner |
|---|---|---|---|---|
| RISK-SCOPE-CREEP | Copying Superhuman, Missive, or Proton | Connector stays missing | PRD out-of-scope list | Jeremy Longshore |
| RISK-CLOUD-PREVIEW | Spark's pattern: local index, then ship the hits | IntentMail would repeat it via semantic search | REQ-FETCH and REQ-EMBED | Jeremy Longshore |
| RISK-ACCIDENTAL-SEND | A send tool with no draft confirmation | Unlike HEY and the Himalaya flags | CTRL-SEND-ABSENT | Jeremy Longshore |

Refresh when a named peer ships a local FTS plus a default-off send tool for generic IMAP. No calendar date was set. Owner of the refresh: unassigned.

### Shared module: metrics

| Metric ID | Question | Formula | Source | Owner |
|---|---|---|---|---|
| METRIC-PEER-GAP | Does a peer now meet the seven-point bar? | Recount the note's seven rows | SRC-COMP | Unassigned |

No baseline number. The metric is a future recount, not a dashboard.

## Evidence register

| Claim | State | Sources | Owner |
|---|---|---|---|
| Camp split and seven-point bar | provided | SRC-COMP | Jeremy Longshore |
| Upgrade matches that bar's first items and defers drafts | derived | SRC-COMP, SRC-GH-160, SRC-ASSIGNMENT | Jeremy Longshore |
| Prices and shares | unknown | Not re-verified; shares were never claimed | Unassigned |

## Traceability

| From ID | Relationship | To ID | Rationale |
|---|---|---|---|
| OBJ-ANY-IMAP | traces-to | REQ-CONNECTOR | The bar's first capability |
| OBJ-LOCAL-COPY | traces-to | REQ-SEARCH | The bar's search capability |
| RISK-SCOPE-CREEP | traces-to | TASK-CONNECTOR | The connector is the work that should land first |

## Human review

- **Required:** Yes
- **Status:** Not started
- **Reviewers:** Unassigned
- **Approval evidence:** Unknown.
