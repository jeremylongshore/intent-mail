# Provider conformance qualification

Status: **In development until the published commit's qualification jobs pass.** The harness uses synthetic accounts and deterministic fixtures; it does not certify production operation or a live mailbox.

## Reproduce

```sh
npm ci
npm run test:providers -- --changes 10000
# Run one provider independently:
npm run test:providers -- --provider graph --changes 10000
```

Each provider runs in a fresh process with a private temporary SQLite database and archive. The CLI prints a content-free JSON receipt. `--receipt /private/directory/new-receipt.json` also writes a new mode-0600 file; its existing parent must be owned, private (0700) and outside Git. Existing receipts are never overwritten. CI runs the same 10,000-change command independently for IMAP, Gmail and Graph; its logs associate receipts with the tested commit. No owner credentials are required or inherited by collector children.

The regular test suite also runs the entire contract with 100 changes per provider. These are real native collectors and SQLite transactions. IMAP talks TLS to a local protocol fixture; Gmail uses the actual SDK/client with a scripted transport; Graph uses its actual client with scripted fetch responses. The separate pinned Dovecot qualification covers a real IMAP server. Scripted provider responses cannot establish live-service compatibility by themselves.

## Corpus and checks

The shared event corpus contains 6,000 initial arrivals, 2,000 additional arrivals, 1,000 flag changes, 500 moves and 500 removals. It spans INBOX, Sent, Projects/Deep and Archive, Unicode MIME and binary attachments. An independent event-history projection defines the expected sources, normalized identities and current memberships. The receipt includes the corpus SHA-256.

Every provider is killed with SIGKILL inside a page transaction, inside cursor publication, and immediately after a committed bounded turn. The parent verifies SQLite integrity, rollback of uncommitted rows/cursors and preservation of committed state. **Only after confirmed child death**, the fixture sets its dead lease's expiration to zero to simulate elapsed lease time. This test does not measure real lease waiting duration; the resumed collector still uses normal fenced admission.

After initial recovery, the harness injects a transient provider error, applies moves/removals/flags, then expires cursors (Gmail history 404, Graph delta 410, IMAP Archive UIDVALIDITY change). A final replay must converge to the same result. At every completed phase it checks every preserved original and part hash, exact source identity sets, source-to-message bindings, normalized flags, current memberships, absence of unresolved quarantine, complete coverage and foreign keys. Missing or duplicate identities fail the command.

Expected final counts for the 10,000-change corpus:

| Provider | Normalized messages | Preserved source identities | Current memberships |
| --- | ---: | ---: | ---: |
| Gmail | 8,000 | 8,000 | 21,500 |
| Graph | 8,000 | 8,500 | 7,500 |
| IMAP | 9,000 | 9,000 | 7,500 |

Provider removals retain archived originals. Graph preserves historical folder copies under a stable immutable message ID. IMAP source identities include folder, UIDVALIDITY and UID, so a move and subsequent epoch change intentionally preserve additional identities. Gmail preserves inline MIME body parts in addition to attachments; its part count is not an attachment count.

HTTP traces must contain only GET requests. IMAP traces must use EXAMINE and BODY.PEEK and contain no mutation verbs; final fixture bytes and flags must match the corpus world. Receipts report observed zero write calls only after these assertions pass. These observations describe fixture traffic, not unobserved live traffic.

The harness exposed a Graph coverage defect: retained delta cursors kept their previous collection-cycle generation. Cursor publication now stamps the current job cycle within the same fenced transaction. A native regression test checks a bounded partial turn followed by complete coverage over repeated incremental cycles, preserving source IDs.

## Optional explicitly consented live smoke

This command contacts the selected real account and may advance its local archive and cursors. Use it only with recorded owner consent for that account, an approved ingestion policy, archive OAuth consent where applicable, and a dedicated application grant containing exactly `read` and `sync`. Keep the token and receipt outside Git.

```sh
intentmail archive smoke-provider ACCOUNT_ID \
  --consent-reference OWNER_CONSENT_RECORD_ID \
  --receipt /private/receipts/new-smoke.json \
  --max-messages 10 --max-seconds 30
```

The command accepts at most 100 messages, 10 pages and 60 seconds per turn, subject to the native collector's bounded-operation behavior. The consent reference is an operator-supplied audit reference, not proof that consent was independently verified. A partial turn exits 2 and records `incomplete`; a caught-up observation records `caught-up-at-observation`. Failure receipts contain sanitized diagnostics. Receipts contain counts and account ID, not message content, addresses or credentials. They explicitly report `providerWriteObservation: not-traced`, `lossOrSoakVerified: false` and `syntheticReplayEvidence: false`. Live smoke is optional, absent from CI and has not been run as part of synthetic qualification.

## Provider contracts checked on 2026-12-08

- Gmail requires full synchronization when a requested history ID is unavailable (404): [synchronization guide](https://developers.google.com/workspace/gmail/api/guides/sync). Collection uses [gmail.readonly](https://developers.google.com/workspace/gmail/api/auth/scopes).
- Gmail child parts belong to multipart containers, while non-container text parts have no children: [MessagePart schema](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages#MessagePart). The fixture must preserve that distinction when representing inline text and attachments.
- Graph tracks messages with per-folder next/delta links: [message delta guide](https://learn.microsoft.com/en-us/graph/delta-query-messages). `Prefer: IdType="ImmutableId"` is required on relevant requests; IDs survive moves within a mailbox, with documented archive-mailbox/export exceptions: [immutable IDs](https://learn.microsoft.com/en-us/graph/outlook-immutable-id). Original MIME comes from [message GET /$value](https://learn.microsoft.com/en-us/graph/api/message-get?view=graph-rest-1.0), using Mail.Read for full content.
- IMAP read-only selection, BODY.PEEK and UIDVALIDITY behavior follow [RFC 9051](https://www.rfc-editor.org/rfc/rfc9051.html).

Production seven-day operation, long outage recovery, disaster restore, export portability and workload/latency benchmarks remain separately tracked requirements. Passing this finite synthetic corpus does not establish those outcomes.
