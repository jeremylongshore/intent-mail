# Exact-subject search on the 100,000-message synthetic corpus

Both engines returned the expected message and matched the account and attachment filters for all 100 queries. Both ran with four CPU cores, an 8 GiB shared memory limit, four readers and a fifth process updating the index.

| Measurement | IntentMail | Notmuch 0.38.3 |
|---|---:|---:|
| Exact matches | 100/100 | 100/100 |
| Warm p95, 96 queries | 92 ms | 85 ms |
| Updates completed while all readers were active | 133 | 6 |
| Measured build time | 17.0 s | 90.4 s |
| Measured storage | 57,544,704 bytes | 202,424,689 bytes |

IntentMail kept client processes open and inserted structured rows and search indexes into SQLite. Notmuch started a CLI process per query and indexed raw MIME in three Maildirs. Its storage figure covers the three index directories and excludes raw Maildir files. IntentMail's figure covers the benchmark SQLite database. Indexing times and bytes therefore measure different work. The first Notmuch queries used a warm OS cache, while IntentMail's first four queries shared a verified cold start. The warm p95 values each come from one run with different numbers of overlapping updates.

Run the two harnesses from the repository root on Linux with the project dependencies, Python 3 and Notmuch installed.

```sh
systemd-run --user --scope -p MemoryMax=8G -p MemorySwapMax=0 taskset -c 0-3 node --import tsx tests/qualification/lexical-load.mts
systemd-run --user --scope -p MemoryMax=8G -p MemorySwapMax=0 taskset -c 0-3 node --import tsx tests/qualification/notmuch-load.mts
```

Both commands create private temporary synthetic data and print aggregate receipts. The fixture seed, corpus hash and measured values are in the adjacent JSON receipts.
