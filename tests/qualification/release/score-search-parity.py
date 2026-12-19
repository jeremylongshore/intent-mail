"""Aggregate private, paired IMAP and MCP observations without printing search data."""
import json
import math
import statistics
import sys

CATEGORIES = {"sender", "recipient", "subject", "body", "date"}


def uids(values):
    if not isinstance(values, list) or any(type(v) is not int or not 1 <= v < 2**32 for v in values):
        raise ValueError("invalid UID")
    unique = set(values)
    if len(unique) != len(values):
        raise ValueError("duplicate UID")
    return unique


def score(samples):
    seen = set()
    latencies = []
    categories, folders = set(), set()
    covered, missed, extra = 0, 0, 0
    account = None
    for sample in samples:
        if not isinstance(sample, dict) or set(sample) != {
            "account", "folder", "role", "category", "query", "uidValidity", "archiveUidValidity",
            "providerUids", "archiveUids", "mcpMs",
        }:
            raise ValueError("unexpected observation")
        if not all(isinstance(sample[k], str) and sample[k].strip() for k in ("folder", "query")):
            raise ValueError("missing search scope")
        if type(sample["account"]) is not int or sample["account"] <= 0:
            raise ValueError("invalid account")
        if account is not None and account != sample["account"]:
            raise ValueError("mixed accounts")
        account = sample["account"]
        if sample["category"] not in CATEGORIES or sample["role"] not in ("inbox", "sent"):
            raise ValueError("unknown category or role")
        for field in ("uidValidity", "archiveUidValidity"):
            uids([sample[field]])
        if sample["uidValidity"] != sample["archiveUidValidity"]:
            raise ValueError("incomparable epochs")
        key = (sample["folder"], sample["query"].strip())
        if key in seen:
            raise ValueError("duplicate search")
        seen.add(key)
        ms = sample["mcpMs"]
        if type(ms) not in (int, float) or not math.isfinite(ms) or ms < 0:
            raise ValueError("invalid elapsed time")
        latencies.append(ms)
        provider = uids(sample["providerUids"])
        archive = uids(sample["archiveUids"])
        if provider:
            categories.add(sample["category"])
            folders.add(sample["role"])
        covered += len(provider & archive)
        missed += len(provider - archive)
        extra += len(archive - provider)
    matches = covered + missed
    median = statistics.median(latencies) if latencies else None
    return dict(searches=len(seen), matchedProviderHits=covered, missingProviderHits=missed,
                additionalArchiveHits=extra, recall=covered/matches if matches else None,
                medianMcpMs=median, coveredCategories=sorted(categories), coveredFolderRoles=sorted(folders),
                passed=len(seen) >= 20 and categories == CATEGORIES and folders == {"inbox", "sent"}
                and missed == 0 and median is not None and median < 500)


if __name__ == "__main__":
    try:
        with open(sys.argv[1], encoding="utf-8") as source:
            report = score(json.loads(line) for line in source)
        print(json.dumps(report, sort_keys=True))
        sys.exit(0 if report["passed"] else 2)
    except (ValueError, IndexError, OSError, TypeError, OverflowError):
        sys.exit("Invalid private search observations.")
