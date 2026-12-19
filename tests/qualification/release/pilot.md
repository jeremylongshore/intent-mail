# Seven-day archive pilot assessment

Run one assessment per account and selected folder set. Before collection starts, record the UTC start time, configured collection interval, source selection and provider identity in the private pilot record. Use one stable identifier namespace across the independent provider inventory and local archive inventory. Compare the same message population at the same observation cutoff. For IMAP, include the folder and UIDVALIDITY epoch when matching UIDs. A change of scope or interval needs a new observation window.

Keep raw inventories, mappings and operator notes in a private directory. The JSONL input begins with a header containing schema version 2, start time (Unix seconds), interval (seconds), archive account ID, backend and selection. Each following record represents one scheduled interval. The examples below contain invented identities.

```jsonl
{"schema":2,"start":1893456000,"interval":300,"accountId":1,"backend":"gmail-api","selection":"mailbox-excluding-spam-trash"}
{"at":1893456000,"accountId":1,"backend":"gmail-api","selection":"mailbox-excluding-spam-trash","status":"healthy","interventions":0,"caughtUpAt":1893455980,"providerIds":["synthetic-A"],"archiveIds":["synthetic-A"],"explainedMissingIds":[]}
{"at":1893456300,"accountId":1,"backend":"gmail-api","selection":"mailbox-excluding-spam-trash","status":"provider-outage","cause":"throttled","interventions":0}
```

For each healthy row, take the account and selection from its private receipt (Gmail `scope` or Graph `folders`), and specify the backend that produced it. For IMAP, use the selected folder IDs and qualify each message identity with its folder and UIDVALIDITY. Include the account, backend and selection on outage records too. Schema 2 rejects a change of population within a window. Legacy schema 1 retains numerical scoring and reports `scopeChecked: false`. Require `scopeChecked: true` for new pilot evidence.

For each healthy provider observation, independently enumerate selected IDs from the provider and collect the corresponding locally present identities. Supply the most recent evidenced collector catch-up timestamp, or null when unknown. A gap in collector telemetry alone cannot establish a provider outage. Use an outage record only when independent evidence establishes throttling, maintenance or provider unavailability. Retain the supporting receipt privately. List an explained missing identity only when the private reconciliation log documents why its absence is expected. Count manual recovery interventions once in the interval where each occurred, including during outages.

```sh
python3 tests/qualification/release/score-pilot.py /private/pilot/observations.jsonl
```

The command emits aggregate JSON. Exit 0 means the supplied observations satisfy the numerical gates. Exit 2 means the window is incomplete or a gate was missed. Invalid input exits 1. The scorer requires a sample in every interval, a completed seven days, at least one healthy observation with a selected identity, zero unexplained missing observations, at least 99% healthy samples within two intervals, and at most one recovery intervention. Repeated missing IDs count once per affected observation. Verify account scope, inventory independence, exclusions and explanations against the private source receipts before signing off. Synthetic test runs exercise the scoring rules only.

For a whole-mailbox Gmail pilot, capture the local half of each comparison from the built checkout. Set `INTENTMAIL_DB_PATH` and `INTENTMAIL_ACCESS_TOKEN_FILE` to the existing archive and its account-scoped read grant. In a private directory, use a fresh receipt filename for each observation.

```sh
(umask 077; set -C; node tests/qualification/release/observe-gmail-archive.mjs "$account_id" mailbox-excluding-spam-trash > "$receipt")
```

Use `mailbox-including-spam-trash` when that matches the enrolled collector. Check exit status before using the receipt. The read transaction captures present Gmail mailbox message IDs and the durable sync time from one archive snapshot. Partial coverage, quarantine, disconnection, a pending purge or an unknown or future sync time yields no catch-up timestamp. Pair the receipt with a separately collected Gmail message-ID inventory for the same account, scope and cutoff. The receipt alone cannot establish provider health or message parity.

For an enrolled Gmail archive, append `--compare-provider` to the observation command to capture both inventories together. This requires the archive OAuth configuration, a currently usable access token and the enrolled archive consent. The command opens SQLite read-only, including in this mode. A required token refresh that needs persistence must be handled by the regular collector. The comparison checks the provider account identity, enumerates every page, and requires the Gmail history ID to remain stable through the local read. Discard failed attempts and retry within the same interval. A changed mailbox or failed observation does not qualify as a provider outage. Copy `at`, `caughtUpAt`, `archiveIds` and `providerIds` from a successful private receipt into the scorer observation and record interventions and documented explanations separately.

### Search parity on a live IMAP mailbox

For the separate search gate, collect at least 20 distinct, equivalent live IMAP and MCP queries on an authorized account. Cover sender, recipient, subject, body and date-range searches across INBOX and Sent. Record the exact selected folder and its role, a stable UIDVALIDITY, the complete IMAP SEARCH UID set, and the present source UIDs for that folder and epoch from every MCP result page. Measure MCP elapsed milliseconds through the final page. Repeat observations if the mailbox changes during the pair. Retain the paired query definitions, timing and content-free log checks privately. A historical archive without its live mailbox cannot supply the provider reading.

Each private JSONL row uses this shape (invented values):

```json
{"account":1,"folder":"INBOX","role":"inbox","category":"subject","query":"subject:synthetic","uidValidity":7,"archiveUidValidity":7,"providerUids":[12],"archiveUids":[12],"mcpMs":25}
```

Run `python3 tests/qualification/release/score-search-parity.py /private/pilot/paired-searches.jsonl`. The aggregate counts missing and additional identities separately. Inspect additional hits for query-semantic differences before accepting parity. A numerical pass requires zero missing provider hits, median latency below 500 ms, and a nonempty live result in each category and folder role. Independently verify the query mapping, account and log redaction before release signoff.

### Microsoft Graph pilot

For an enrolled Outlook account, pass the account ID and one or more selected Graph folder IDs to the built-checkout observer. Keep the folder set fixed throughout the pilot and privately record how each ID maps to the intended folder. Use the same private database and read-grant environment as the Gmail observer.

```sh
(umask 077; set -C; node tests/qualification/release/observe-graph-archive.mjs "$account_id" "$inbox_id" "$sent_id" > "$receipt")
```

The observer verifies the provider identity, independently enumerates each folder with immutable Graph message IDs, reads one SQLite snapshot, then checks each provider checkpoint for changes. Use only successful receipts. A changed folder or inconclusive checkpoint requires a new observation. Each inventory identity encodes both folder and message so a missing folder membership stays visible even when the message exists elsewhere. Supply the two inventories and timestamps to the same pilot scorer. This procedure measures only the named folders.
