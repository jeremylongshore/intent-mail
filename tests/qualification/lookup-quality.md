# Known-item paraphrase evaluation

The fixture contains one answer for each of 100 questions. Ten site names cross ten distinct events, so each target has distractors that share its location and distractors that share its topic. The other messages come from the seeded synthetic corpus. Questions and answers were specified before inspecting search results. Ten wording patterns are reused across sites, which limits what this fixture establishes about new wording and real mailbox traffic.

Each question is submitted verbatim to the account-scoped archive search and semantic search. A third control runs the same token disjunction and BM25 ordering used in the lexical leg of hybrid search. This distinguishes model contributions from differences between the two public query parsers. A rank of null means the target was absent from the first ten results. Each question has one binary relevant result, so Recall@10 is the fraction of targets found. Its nDCG@10 contribution is zero for a miss and 1/log2(rank+1) for a hit.

Run from the repository root with the fixture's pinned all-minilm model available on loopback.

```sh
node --import tsx tests/qualification/lookup-quality.mts 1000
node --import tsx tests/qualification/lookup-quality.mts 100000
```

The harness creates and removes a temporary archive. The larger run indexes 100,000 messages locally and can take several hours on CPU. Both runs use a single reader for relevance measurement. Concurrent latency during sync is a separate qualification.
