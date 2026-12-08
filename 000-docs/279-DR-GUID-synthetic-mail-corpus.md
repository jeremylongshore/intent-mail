# Reproducible synthetic mail corpus and oracle

**Existing:** `src/benchmarks` generates synthetic mail, provider metadata,
replayable changes, independent expected state and versioned relevance
judgments. It accepts a seed and size profile, never an input mailbox. All
addresses and tracking links use reserved example/test/invalid domains.

| Profile | Initial messages | Scripted changes |
| --- | ---: | ---: |
| `standard` | 100,000 | 10,000 |
| `stress` | 1,000,000 | 100,000 |

```bash
npm run corpus -- --profile standard --seed qualification-v1 --out .benchmark/example
```

The output directory must be new. Generation refuses to overwrite an existing
dataset. It streams JSONL with backpressure and writes `manifest.json` only
after all artifacts finish. The manifest records counts, SHA-256 checksums,
versions, seed, provider/folder metadata and a combined digest. It excludes
timestamps and machine paths. Reproducibility requires the same version,
profile, seed and judgment-export options. Generated `.benchmark/` artifacts
are Git-ignored; the generator, oracle, judgment specifications and tests are
version controlled.

## Fixtures and change histories

The three synthetic accounts represent Gmail, generic IMAP and Graph. Fixtures
include INBOX, Sent/localized Sent, a nested Unicode project folder, archive,
Gmail multi-folder membership, forwarded copies with identical MIME in two
accounts, multilingual headers/text, MIME attachments, hostile HTML, tracking
links and prompt-injection text. These are inert test inputs; consumers must
not render their HTML or follow their instructions during ingestion.

Each standard history contains 2,000 appends, 2,000 flag changes, 2,000 moves,
1,000 deletes, 1,000 checkpoints, 1,000 crashes and 1,000 restarts. Crash markers
rotate through after-fetch, before-commit, after-commit and before-checkpoint.
One thousand messages arrive in the affected account while its client is down.
IMAP move events assign a new synthetic provider ID; logical fixture identity
stays stable. Provider IDs are synthetic adapter inputs, not live credentials
or claims of complete provider protocol emulation.

Adapters must map fixture IDs, account IDs and folder IDs to their provider or
storage representation. The corpus is a reusable data/history contract; the
provider fault harness (`intent-mail-yeg`) supplies transport-specific replay.

## Independent expected-state oracle

`CorpusOracle` imports no storage engine, provider adapter or query parser.
It maintains remote truth in memory, applies ordered events and compares an
adapter's normalized output with that truth. Its checks detect missing rows,
duplicate rows, wrong account/folder scope, stale membership, incorrect flags,
incorrect provider identity and changed MIME checksums. It rejects missing,
repeated or out-of-order events and cross-account mutations.

```ts
const oracle = new CorpusOracle(generateMessages(seed, 100_000));
oracle.verify(actualBaselineRows, { accountIds: [2] });
for (const event of generateChanges(seed, 100_000, 10_000)) oracle.apply(event);
oracle.verify(actualCurrentRows, { accountIds: [2] });
```

Supply rows for the requested scope only. The oracle models **current provider
membership**. A retained archive may also hold deleted/historical sources;
project its currently present view for this comparison, and test its retention
policy separately. Remote deletes do not instruct an archive to erase history.

| Artifact | Meaning |
| --- | --- |
| `messages.jsonl` | Initial message metadata and base64 RFC MIME |
| `changes.jsonl` | Ordered remote changes and client fault markers |
| `expected-baseline.jsonl` | Initial normalized source state |
| `expected-after-changes.jsonl` | Current state after every scripted change |
| `judgments-development.jsonl` | Baseline relevance IDs for eight development queries |
| `manifest.json` | Completion marker and exact artifact counts/checksums |

The generator streams full messages; the oracle holds normalized truth in
memory. The stress profile therefore requires memory proportional to one
million identities, in addition to output disk space. It is an explicit
optional workload, not a lightweight default.

## Relevance and held-out evaluation

`queries-v1.ts` contains explicit fixture relevance specifications using known
topic, project, account, folder, attachment and fixture labels. The oracle
derives relevant IDs from those labels without asking the search engine under
test. Judgments are versioned as `intentmail-relevance-v1`; corpus data is
versioned as `intentmail-synthetic-v1`.

Eight queries are available for development. Four disjoint query IDs are
reserved for held-out release evaluation; normal generation does not emit
their answers. After a candidate and its tuning choices are frozen, use
`--release-judgments` in a separate new output directory to generate
`judgments-held-out.jsonl`. Do not use those answers for tuning. The manifest
explicitly records whether held-out answers were exported.

Exported judgments describe the baseline snapshot. For a post-change retrieval
benchmark, apply the history to the oracle and call `relevantIds(query)` on
that state. Preserve the corpus/judgment versions with each score. These
synthetic labels are a reproducible correctness baseline; they do not establish
real-world semantic-search quality or a market-leading claim.

## Qualification evidence

Tests generate the complete 100k standard stream twice and require identical
digests. They parse the generated MIME, replay all 10k changes, and deliberately
drop, duplicate, mis-scope and corrupt rows to verify that the oracle rejects
them. Artifact tests independently re-hash written files, check physical line
counts, preserve an existing output on repeated invocation, and confirm that
held-out answers are absent by default. Small golden message/history digests
detect unintended version drift.

The `qualification-v1` standard artifact set produced combined digest
`e72f5554b714a4be4d0266d9810bcecf02303239a2b001ed93b666c264110f7b`, with
100,000 baseline rows and 101,000 current rows after replay. A separate
`stress-proof-v1` streaming smoke check generated exactly 1,000,000 messages
with digest `0f5079f730e67830739b11a628e20d2ba62ca4fc59e7f3bfd8b81d6d6d756502`.
This verifies generation scale; it is not a retrieval latency or provider
reliability measurement. Those measurements belong to the benchmark and
conformance workstreams.
