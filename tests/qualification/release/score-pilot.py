"""Score a private JSONL pilot stream. Print only aggregate counts and gate results."""
import json
import sys
import time

DAY = 86_400


def integer(value, minimum=0):
    if type(value) is not int or value < minimum:
        raise ValueError("invalid integer")
    return value


def ids(value):
    if not isinstance(value, list) or not all(isinstance(v, str) and v for v in value):
        raise ValueError("invalid identity list")
    result = set(value)
    if len(result) != len(value):
        raise ValueError("duplicate identity")
    return result


def fields(record, expected):
    if not isinstance(record, dict) or set(record) != set(expected.split()):
        raise ValueError("unexpected record fields")


def scope(record):
    account = integer(record["accountId"], 1)
    provider = record["backend"]
    selection = record["selection"]
    if provider == "gmail-api":
        if selection not in ("mailbox-including-spam-trash", "mailbox-excluding-spam-trash"):
            raise ValueError("invalid Gmail scope")
        return account, provider, selection
    if provider in ("microsoft-graph", "imap"):
        folders = ids(selection)
        if folders:
            return account, provider, frozenset(folders)
    raise ValueError("invalid folder scope")


def score(records, now):
    records = iter(records)
    header = next(records, None)
    if not isinstance(header, dict):
        raise ValueError("missing header")
    version = integer(header.get("schema"))
    scope_fields = " accountId backend selection" if version == 2 else ""
    fields(header, "schema start interval" + scope_fields)
    population = scope(header) if version == 2 else None
    if version not in (1, 2):
        raise ValueError("unsupported schema")
    start = integer(header["start"])
    interval = integer(header["interval"], 1)
    duration = 7 * DAY
    if interval > duration:
        raise ValueError("interval exceeds pilot")
    slots = (duration + interval - 1) // interval
    seen = set()
    exclusions = {}
    healthy = fresh = missing = interventions = compared = 0
    for sample in records:
        status = sample.get("status") if isinstance(sample, dict) else None
        common = "at status interventions" + scope_fields
        if status == "healthy":
            fields(sample, common + " caughtUpAt providerIds archiveIds explainedMissingIds")
        elif status == "provider-outage":
            fields(sample, common + " cause")
        else:
            raise ValueError("unknown observation status")
        if version == 2 and scope(sample) != population:
            raise ValueError("observation scope changed during pilot")
        at = integer(sample["at"])
        if not start <= at < min(now + 1, start + duration):
            raise ValueError("observation outside pilot")
        slot = (at - start) // interval
        if slot in seen:
            raise ValueError("duplicate observation slot")
        seen.add(slot)
        interventions += integer(sample["interventions"])
        if status == "provider-outage":
            cause = sample["cause"]
            if cause not in ("throttled", "provider-unavailable", "provider-maintenance"):
                raise ValueError("unknown provider exclusion")
            exclusions[cause] = exclusions.get(cause, 0) + 1
            continue
        healthy += 1
        caught = sample["caughtUpAt"]
        if caught is not None:
            if integer(caught) > at:
                raise ValueError("future collector observation")
            fresh += at - caught <= 2 * interval
        expected = ids(sample["providerIds"])
        absent = expected - ids(sample["archiveIds"])
        explained = ids(sample["explainedMissingIds"])
        if not explained <= absent:
            raise ValueError("explanation does not match a missing identity")
        compared += len(expected)
        missing += len(absent - explained)
    complete = now >= start + duration and len(seen) == slots
    return dict(scopeChecked=version == 2, completeWindow=complete, expectedSamples=slots, observedSamples=len(seen),
                missingSamples=slots-len(seen), healthySamples=healthy, freshSamples=fresh,
                freshnessRate=fresh/healthy if healthy else None, exclusionCounts=exclusions,
                selectedIdentityComparisons=compared, unexplainedMissingObservations=missing,
                recoveryInterventions=interventions,
                passed=complete and healthy > 0 and compared > 0 and fresh*100 >= healthy*99
                and missing == 0 and interventions <= 1)


if __name__ == "__main__":
    try:
        with open(sys.argv[1], encoding="utf-8") as source:
            report = score((json.loads(line) for line in source), int(time.time()))
        print(json.dumps(report, sort_keys=True))
        sys.exit(0 if report["passed"] else 2)
    except (ValueError, IndexError, OSError, TypeError):
        sys.exit("Invalid pilot evidence. Check the private input and its schema.")
