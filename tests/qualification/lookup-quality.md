# Known-item paraphrase evaluation

The fixture contains one answer for each of 100 questions. Ten site names cross ten distinct events, so each target has distractors that share its location and distractors that share its topic. The other messages come from the seeded synthetic corpus. Questions and answers were specified before inspecting search results. Ten wording patterns are reused across sites, which limits what this fixture establishes about new wording and real mailbox traffic.

Each question is submitted verbatim to the account-scoped archive search and semantic search. A third control runs the same token disjunction and BM25 ordering used in the lexical leg of hybrid search. This distinguishes model contributions from differences between the two public query parsers. A rank of null means the target was absent from the first ten results. Each question has one binary relevant result, so Recall@10 is the fraction of targets found. Its nDCG@10 contribution is zero for a miss and 1/log2(rank+1) for a hit.

Run from the repository root with the fixture's pinned all-minilm model available on loopback.

```sh
node --import tsx tests/qualification/lookup-quality.mts 1000
node --import tsx tests/qualification/lookup-quality.mts 100000
```

The harness creates and removes a temporary archive. The larger run indexes 100,000 messages locally and can take several hours on CPU. Both runs use a single reader for relevance measurement. Concurrent latency during sync is a separate qualification.

### Concurrent lookup during incremental indexing

Supply a new output path to preserve the completed synthetic index. Keep it on the same filesystem as the temporary directory. The load harness copies that database before starting four search processes and a fifth process that commits generated messages through archive upsert. Every search uses the production hybrid path, including its incremental indexer.

```sh
fixture_dir=$(mktemp -d)
node --import tsx tests/qualification/lookup-quality.mts 100000 "$fixture_dir/archive.db"
systemd-run --user --scope -p MemoryMax=8G -p MemorySwapMax=0 taskset -c 0-3 \
  node --import tsx tests/qualification/hybrid-load.mts "$fixture_dir/archive.db"
```

The receipt includes latency for all 100 queries, the number of writes committed while all four readers were active, and the number that entered the vector index. Fixture validation warms the archive cache. CPU and memory figures cover the archive clients and writer. The loopback inference service runs outside their cgroup. This measures hybrid search under concurrent archive writes, including any inference queue delay at the local model service.

The 1,000-message run recorded 2,133 ms p95 for 100 queries. Seventy-three collector writes overlapped all four readers and 73 new messages entered the vector index. The 100,000-message relevance run shared the same model service during this measurement. This smaller run exceeded the proposed 2,000 ms threshold and does not establish the release-scale result.

An in-memory comparison scanned 100,000 synthetic 384-dimensional vectors for each of ten queries, alternating the previous and revised rankers on one CPU. All ten ordered top-50 lists matched. Median scan time fell from 866.5 ms to 318 ms. This timing excludes SQLite, model inference, and concurrent writes.

Repeating the concurrent 1,000-message workload on the revised ranker gave 1,880 ms p95. 56 writes overlapped all four readers and 55 new messages entered the vector index. The original 2,133 ms result remains in the adjacent receipt. Both runs shared the model service with ongoing indexing, so changes in queue delay also affect this comparison.

### notmuch on the same questions

Run `node --import tsx tests/qualification/notmuch-lookup-quality.mts 100000` with notmuch on PATH. Both harnesses use the same fixture builder, ordered subjects, bodies, target IDs and questions. The notmuch harness first verifies each target by its Message-ID. It submits each question verbatim and then repeats it with its words joined by OR. It uses the default notmuch ordering with an identical date for every message.

On 100,000 synthetic messages, notmuch 0.38.3 found all 100 targets by ID. Verbatim questions retrieved zero targets in the first ten. The word-disjunction variant retrieved 26 and scored 0.110 nDCG@10. Indexing took 95.9 seconds after writing the messages. This measures this set of paraphrases and order of results. Exact-filter lookups use a separate fixture. Per-question ranks and the corpus fingerprint are in `notmuch-lookup-100k.json`.

### Concurrent search across all held-out questions

The current load harness assigns each of the 100 questions to one of four readers and checks the expected provider message ID. The earlier 1,000-message latency receipts repeated the roof-leak question across ten sites. On the full question set at 1,000 messages, all 100 targets appeared in the first ten results under concurrent writes. Warm p95 was 1,801 ms, 59 writes overlapped all four readers, and 56 new messages entered the index. The receipt in `hybrid-load-1k-heldout.json` records the rank and latency for each question. The inference service also served the ongoing 100,000-message build.
