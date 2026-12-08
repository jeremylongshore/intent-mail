# Private mail operator comparison

Date: 2026-12-08. Bead: `intent-mail-4pp`. Evidence status: **Existing, observed synthetic behavior** where explicitly measured; implementation decisions below are **Proposed**. This is a bounded build-versus-integration assessment, not evidence that IntentMail is best in market.

## Decision

**Continue IntentMail's existing policy, provider and workflow implementation. Integrate through the open-format import/export boundary; do not replace its core store in this iteration.** Himalaya/Neverest is a credible, substantially lighter SSH alternative and a useful interoperability target. Mail Archiver is a credible web/archive alternative with working original-message recovery and scoped agent access. Neither should be described as lacking these capabilities.

The evidence changes execution priorities: finish original MIME preservation before claiming a complete archive, qualify external EML interoperability, and reduce cold CLI startup. Existing Beads `intent-mail-c0q`, `intent-mail-yyt` and `intent-mail-8fz` now contain those concrete findings. No parallel issue system or duplicate implementation epic was created.

Replacing the core today would require migrating source identities, policy state, grants, audit records and cursors into a different authority. This exercise proves successful IMAP workflows in the alternatives, but does not prove that migration or their behavior under IntentMail's Gmail/Graph consent, revocation, recovery and fault-injection contracts. Those are **unobserved**, not asserted vendor deficiencies. Keep the existing ImapFlow, mailparser and provider SDK boundaries; do not write another MIME parser. Use RFC 5322 originals and manifests as the portable boundary rather than reading another product's private database schema.

Revisit a read-only Neverest/pimdir adapter if repeated corpus tests show a substantial reliability/resource advantage or if IntentMail cannot meet its release gates. Such an adapter must preserve per-account policy, immutable provenance, original hashes, cancellation and the existing read-only OAuth contract before replacing a collector. This comparison alone does not qualify that replacement.

## Operator fit and scope

The owner's stated workflow is SSH into the dev server while traveling; Beast v4 is a home desktop, not the availability dependency. All exercises ran headlessly on the dev server. CLI/MCP processes and private data stayed server-side; a deployed web interface would be reached through the approved private-access path. No delivery routing, live account, mail forwarding or production service was changed.

The same official Dovecot 2.4.5 fixture served 120 deterministic synthetic messages, 40 each in `personal`, `business`, and `work`. These names represent test identities, not an approval to copy employer mail. Each account had INBOX, German SPECIAL-USE Sent, a nested Unicode folder, and Archive. The existing corpus generator supplies Unicode, duplicate forwards, attachments and deliberately hostile text/HTML. Seeing those records is not an HTML-sanitization or prompt-injection qualification.

Seed: `operator-comparison-v1`; corpus implementation: `src/benchmarks/corpus.ts`. The [machine-readable receipt](290-RA-ANLY-private-mail-comparison-receipt.json) records fixture and original-hash fingerprints, tool versions, counts, scope probes and limits. Scripts assert results against the generated corpus, not against a manually curated expected answer.

This is a 120-message smoke comparison. It does **not** replace the 100k-message/10k-change qualification, million-message stress profile, retrieval judgments, seven-day pilot or clean-machine/offsite restore gates. Only IMAP was exercised; Google and Microsoft API claims for the alternatives remain untested here.

No consenting target-operator sessions were supplied. The owner workflow above is grounded in the request; hands-on actions were automated by the agent. No human task completion, satisfaction, mobile usability or two-operator observation is claimed. Those outcomes remain **Unknown**, as allowed by this Bead's “when available” criterion.

## Pinned inputs

| Component | Tested input | Source/license observed |
|---|---|---|
| IntentMail | Compiled main `592246b9f783c3b9c1c7f104154456a4f2098289`; package 0.5.1 plus subsequent main work; Node 22.23.1 | Apache-2.0; this repository |
| Himalaya | 3.0.0, Linux x86_64 release binary; source `24f28e0f0a98d646cc72f68680891e8e1aa5ff29` | [Pinned README](https://github.com/pimalaya/himalaya/blob/v3.0.0/README.md), [MIT](https://github.com/pimalaya/himalaya/blob/v3.0.0/LICENSE-MIT) or [Apache-2.0](https://github.com/pimalaya/himalaya/blob/v3.0.0/LICENSE-APACHE) |
| Neverest | 1.0.0, Linux x86_64 release binary; source `83115f3a1e07f74d51ae2a648d3873100e9a4e41` | [Pinned configuration](https://github.com/pimalaya/neverest/blob/v1.0.0/config.sample.toml), [MIT](https://github.com/pimalaya/neverest/blob/v1.0.0/LICENSE-MIT) or [Apache-2.0](https://github.com/pimalaya/neverest/blob/v1.0.0/LICENSE-APACHE) |
| Mail Archiver | 2611.3; source `c9c3a9604810949f587472316476a2f38d9da5ee`; image digest in receipt | [Pinned setup](https://github.com/s1t5/mail-archiver/blob/2611.3/doc/Setup.md), [GPL-3.0 license text](https://github.com/s1t5/mail-archiver/blob/2611.3/LICENSE) |
| PostgreSQL | 17.12, pinned 17-alpine image digest in receipt | Separate application dependency for Mail Archiver |
| Dovecot | 2.4.5 (`0cbb641`), official pinned image in receipt | Existing real-server qualification fixture |

Downloaded release archives were verified against GitHub release asset SHA-256 values: Himalaya `508514408465f03578b36d2c57e7ad5bbcfd023193931d7524a3a36664a2128b`; Neverest `4b0d4e9b9ddbcd57ede8482f94f4bba8d0c117459363a9c0e831fe8599440163`. This is version/content pinning, not a full dependency/license or supply-chain audit. No competitor source code was incorporated into IntentMail.

## Five scripted tasks and observed results

| Task | IntentMail | Himalaya + Neverest | Mail Archiver |
|---|---|---|---|
| Setup and collect | Actual CLI registration and sync: 120 messages. Private profiles, explicit synthetic archive approval, read/sync grant, MCP disclosure policy. `backfillDays=3650` includes old corpus dates. | Neverest `sync --init`: 120 messages in one pimdir. One-way retained archive, all remote-write switches disabled, trusted fixture certificate. Himalaya reads local accounts. | Pinned app + PostgreSQL, first-login password change, three accounts through real CSRF-protected web forms. API/MCP and original storage explicitly enabled. 120 messages. |
| Find across accounts | Three authorized per-account CLI searches aggregate to all 14 expected invoice records. No implicit cross-account search is claimed. | Three `pimdir search` invocations aggregate to the same 14 records across all folders. The general envelope search defaults to one mailbox. | One admin REST query returns the same 14 records across all three assigned accounts. |
| Export original | **Incomplete.** Current parsed mail/attachment metadata cannot reconstruct original bytes. No original export or complete archive claim. | `message read --raw`: 120/120 original SHA-256 matches, including MIME attachments. | REST `/raw`: 120/120 original SHA-256 matches with original storage enabled. Rebuilt `/eml` is a separate endpoint, not used as evidence of original fidelity. |
| Scope an agent | Compiled MCP server with a personal-account read grant returns four expected invoice hits. Other account selection and send attempt denied. | MCP fixed to personal account: authorized inbox read works; foreign mailbox, foreign message ID in a valid personal mailbox, account argument override, and send attempt rejected. | Restricted user assigned personal account only: REST sees 40 messages; foreign folders 404 and foreign search empty. MCP sees only personal account, four invoice hits, empty foreign search; foreign raw export and unknown send tool rejected. |
| Restore | Cold checkpointed SQLite copy, new directory and new CLI processes: all 120 parsed records recovered. **Partial:** no original blobs or clean-host deployment/package recovery proven. | Cold pimdir copy into a fresh container with `--network none`: 120 searchable records and all 120 restored original hashes verified. | PostgreSQL dump and Data Protection keys restored into fresh containers on an internal network: 120 records and all 120 original hashes verified, without provider connectivity. |

The restored containers used the same Docker host. They demonstrate independent application state and offline archive readability; they do not prove recovery after physical host loss, encrypted offsite retrieval, upgrade rollback or missing-key recovery. Those remain `intent-mail-bob`/`intent-mail-btq` work.

After all readers ran, direct read-only inspection confirmed the original counts and flags of all 120 messages in all 12 folders. The combined collector transcript contained no STORE, APPEND, COPY, MOVE, EXPUNGE, CREATE, DELETE or RENAME commands. It did contain SELECT as well as EXAMINE; the combined trace does not attribute each command to a particular product and is not a universal proof that a product cannot write. Fixture setup used a separate unobserved connection.

## Configuration, effort and maintenance implications

**Himalaya/Neverest:** two static user-space binaries, approximately 23.6 MB and 20.3 MB, plus TOML files and one local store. The measured store occupied about 1.7 MiB. Initial Neverest sync took 3.28 seconds with a 21,440 KiB maximum resident set reported by `/usr/bin/time`. No supervisor or seven-day service operation was qualified. Updates must keep the frontend, sync engine and storage format compatible; a version bump needs a copied-store recovery test. Configuration can read secrets from commands; this synthetic-only run used a fixed fixture password. Do not copy that password pattern into production.

**Mail Archiver:** a web process, PostgreSQL, database backup and Data Protection keys. Original bytes are disabled by default and were explicitly enabled in PostgreSQL for this run. The image occupied about 869 MB; a single idle observation showed 214.5 MiB for the app and 88.75 MiB for PostgreSQL. Database size after import was 9,819,827 bytes. These include substantial fixed overhead and are not per-message estimates. Upgrade qualification must cover both application/schema and PostgreSQL compatibility. The tested default configuration warned that mailbox credential encryption lacked a configured key; synthetic credentials were therefore not an at-rest-encryption qualification. The real installation requires deliberate secret/key provisioning. UI external resources were blocked, update hints disabled, and TLS verification retained using the test CA.

**IntentMail:** Node/application dependencies, private SQLite state, private credential files and existing permission checks. It rejected the experiment's initially group-writable parent directory, requiring correction of that newly created fixture directory before registration. Its original storage, unattended operation, offsite coverage and clean-host restore are still in development. The comparison did not deploy a service.

Observed setup corrections are part of the receipt: the initial Mail Archiver launch raced PostgreSQL initialization; the final startup harness waits for TCP readiness and was smoke-tested successfully. Its required password change was handled through the UI. Its default 120-request/minute API limit returned 429 during bulk export; the harness waited and retried. Docker's internal network did not publish a host port; the restore check uses its host-accessible private container address, with no external route. These are recorded experiment adjustments, not unsupported claims of product defects.

On this shared x86_64 host with eight visible CPUs, one cold **compiled** IntentMail invoice search per account took 3154/1892/2332 ms. Himalaya's corresponding cold CLI timings are recorded in the receipt; a single warm Mail Archiver HTTP query took about 27 ms. Different process lifetimes, implementations and concurrent host load make these unsuitable for a product ranking. They do establish an IntentMail cold-start problem worth measuring under `intent-mail-k5v` and fixing in `intent-mail-8fz`. No p50/p95/SLO claim follows from three samples.

## Validation

The synthetic task scripts completed with the observed results above, including exact-original verification after isolated restores and negative MCP scope probes. Standalone strict TypeScript checking covered the four TypeScript harnesses; Python scripts parsed and ran. Repository lint passed with 17 existing warnings, typecheck and server/web builds passed, and the full coverage run passed 749 tests with nine existing skips. Coverage floors passed at 80.21% statements, 72.34% branches, 83.03% functions and 81.51% lines. The opt-in Dovecot regression suite was not rerun as part of that default suite; this comparison itself used the real pinned Dovecot fixture. No production implementation changed in this assessment.

## Reproduction

Use an isolated, private temporary directory on a Linux Docker host with the repository dependencies, Python `requests`/`bs4`, and the checksum-verified binaries above. These scripts are a synthetic comparison harness, not production installers. They refuse fresh-state collisions or use explicitly named comparison containers. Run only one instance at a time.

Create a mode-0700 root outside Git, build IntentMail, then start the fixture in a persistent terminal:

```sh
umask 077
mkdir /tmp/intentmail-comparison-run
npm run build
npx tsx scripts/compare-mail-fixture.ts /tmp/intentmail-comparison-run/fixture
```

Wait for its JSON readiness message. In another terminal, substitute the verified binary paths and run:

```sh
neverest -c /tmp/intentmail-comparison-run/fixture/neverest.toml sync --init --json
python3 scripts/compare-pimalaya.py /tmp/intentmail-comparison-run/fixture /absolute/path/to/himalaya
python3 scripts/compare-mailarchiver-start.py /tmp/intentmail-comparison-run/fixture /tmp/intentmail-comparison-run/mailarchiver
python3 scripts/compare-mailarchiver.py /tmp/intentmail-comparison-run/fixture /tmp/intentmail-comparison-run/mailarchiver/runtime.json
npx tsx scripts/compare-intentmail.ts /tmp/intentmail-comparison-run/fixture
npx tsx scripts/compare-mcp.ts /tmp/intentmail-comparison-run/fixture pimalaya /absolute/path/to/himalaya
npx tsx scripts/compare-mcp.ts /tmp/intentmail-comparison-run/fixture intentmail
npx tsx scripts/compare-mcp.ts /tmp/intentmail-comparison-run/fixture mailarchiver /tmp/intentmail-comparison-run/mailarchiver/runtime.json
python3 scripts/compare-mailarchiver-restore.py /tmp/intentmail-comparison-run/fixture /tmp/intentmail-comparison-run/mailarchiver/runtime.json
npx tsx scripts/compare-mail-flags.ts /tmp/intentmail-comparison-run/fixture
```

Stop the fixture with SIGTERM or Ctrl-C so it writes the redacted command transcript and removes its Dovecot container. The final summary validates count/hash invariants before emitting a credential-free receipt:

```sh
python3 scripts/summarize-mail-comparison.py /tmp/intentmail-comparison-run/fixture
docker rm -f intentmail-comparison-archiver intentmail-comparison-postgres intentmail-comparison-restored-app intentmail-comparison-restored-db
docker network rm intentmail-comparison-restore
```

Retain raw experiment outputs privately while reviewing. Do not commit generated tokens, API keys, database dumps, Data Protection keys, original runtime configuration or downloaded binaries. The publication receipt contains aggregates, synthetic names, content hashes and scope outcomes only. A future run's timings, generated IDs and response hashes will vary; the corpus/original fingerprints and result invariants should not.
