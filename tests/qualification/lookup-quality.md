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

### 100,000-message results

The full corpus fingerprint matched the notmuch run. On the 100 known-item questions, the hybrid search found all targets in the first ten and scored 0.809 nDCG@10. The token-disjunction BM25 control found 80 and scored 0.459. The archive's verbatim lexical query found zero. These gains apply to the ten event wordings crossed with ten locations in this fixture. Individual ranks, the model digest and corpus fingerprint are in `lookup-quality-100k.json`.

The first complete vector index occupied 205,307,904 bytes of SQLite pages, including 153,600,000 vector payload bytes. A 15-second polling observer saw 100,000 rows 6,468 seconds after the process started (about 64.7 seconds per 1,000 rows including fixture creation and shared-host contention). The archive client was limited to four CPUs, 8 GiB of RAM and zero swap, with 279,662,592 bytes of cgroup peak memory by this observation. The inference service was outside this limit. This relevance run used the exact ranker from before the optimization at `9b8f809`.

Four concurrent readers on the revised ranker found all 100 known targets while a fifth process committed writes. Warm p95 was 3,127 ms, above the 2,000 ms target. During that run, 116 commits overlapped all readers and 120 new messages entered the index. The separate relevance process was active on the same host. The full latency and rank samples are in `hybrid-load-100k-overlap.json`.

A second run after the relevance process exited found all 100 targets with 106 overlapping commits and 103 newly indexed messages. Warm p95 was 2,874 ms and maximum latency was 3,602 ms. Both measurements missed the 2,000 ms threshold. The second run's samples are in `hybrid-load-100k.json`.

The native SQLite cosine-distance scan (sqlite-vec 0.1.9) completed the same workload at **1,740 ms p95**, and a second run measured **1,906 ms p95**. Maximum latencies were 2,173 and 2,460 ms. Both runs found all 100 targets at ten results and scored 0.809 nDCG@10. The two runs recorded 59 and 55 commits overlapping all four readers, respectively. They used the same prebuilt 100,000-message corpus, four archive CPUs, 8 GiB client limit, zero client swap allowance and separate loopback inference service. The two per-query receipts are `hybrid-load-100k-native.json` and `hybrid-load-100k-native-repeat.json`. Unsupported platforms use the JavaScript scanner; the native timing applies to Linux x64.
