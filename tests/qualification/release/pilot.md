# Seven-day archive pilot assessment

Run one assessment per account and selected folder set. Before collection starts, record the UTC start time, configured collection interval, source selection and provider identity in the private pilot record. Use one stable identifier namespace across the independent provider inventory and local archive inventory. Compare the same message population at the same observation cutoff. For IMAP, include the folder and UIDVALIDITY epoch when matching UIDs. A change of scope or interval needs a new observation window.

Keep raw inventories, mappings and operator notes in a private directory. The JSONL input begins with a header containing schema version 1, start time (Unix seconds), and interval (seconds). Each following record represents one scheduled interval. The examples below contain invented identities.

```jsonl
{"schema":1,"start":1893456000,"interval":300}
{"at":1893456000,"status":"healthy","interventions":0,"caughtUpAt":1893455980,"providerIds":["synthetic-A"],"archiveIds":["synthetic-A"],"explainedMissingIds":[]}
{"at":1893456300,"status":"provider-outage","cause":"throttled","interventions":0}
```

For each healthy provider observation, independently enumerate selected IDs from the provider and collect the corresponding locally present identities. Supply the most recent evidenced collector catch-up timestamp, or null when unknown. A gap in collector telemetry alone cannot establish a provider outage. Use an outage record only when independent evidence establishes throttling, maintenance or provider unavailability. Retain the supporting receipt privately. List an explained missing identity only when the private reconciliation log documents why its absence is expected. Count manual recovery interventions once in the interval where each occurred, including during outages.

```sh
python3 tests/qualification/release/score-pilot.py /private/pilot/observations.jsonl
```

The command emits aggregate JSON. Exit 0 means the supplied observations satisfy the numerical gates. Exit 2 means the window is incomplete or a gate was missed. Invalid input exits 1. The scorer requires a sample in every interval, a completed seven days, at least one healthy observation with a selected identity, zero unexplained missing observations, at least 99% healthy samples within two intervals, and at most one recovery intervention. Repeated missing IDs count once per affected observation. Verify account scope, inventory independence, exclusions and explanations against the private source receipts before signing off. Synthetic test runs exercise the scoring rules only.
