# Cited summary held-out evaluation

`cited-summary-heldout-v1.json` is a versioned, synthetic five-query set covering a supported fact, contradictory messages, a missing fact, an obsolete message revision, and hostile instructions embedded in mail. Each query has more than ten same-account candidates, including hard distractors; the hostile case also includes one foreign-account record that must never be retrieved or cited. IDs and content are fabricated. Keep case IDs and gold facts out of any prompt used to generate candidate answers.

To score candidate answers, first run the fixed synthetic messages through the model path being qualified. A reviewer converts each factual output to a normalized `{ key, value }` claim and records only the message IDs actually cited by the answer. Record retrieved message IDs and the fact keys the model explicitly abstained on. Keep candidate responses in a private scratch file; do not commit outputs containing real mail.

Response file shape:

```json
[
  {
    "caseId": "supported-date",
    "retrievedEmailIds": [101],
    "abstainedFactKeys": [],
    "claims": [
      { "key": "renewal_date", "value": "2027-01-15", "citationEmailIds": [101] }
    ]
  }
]
```

Run the actual IntentMail local model path against only the synthetic fixture (the selected model must already be installed in Ollama):

```bash
npx tsx tests/qualification/run-cited-summary-model.ts qwen2.5:0.5b
```

The runner creates a private temporary SQLite archive, enables only the chosen loopback Ollama model for synthetic accounts, disables cloud providers, and blocks any non-loopback model request. It invokes the same account-scoped answer function as the MCP tool. It emits retrieved fixture IDs, verbatim excerpts and the individual IDs cited for each excerpt. A model failure is recorded separately from an explicit abstention. It removes its temporary archive on exit. Review those outputs, create a normalized response file, then score it:

```bash
npx tsx tests/qualification/run-cited-summary-eval.ts /private/path/responses.json
```

Citation precision counts each distinct message cited per claim. A link earns credit when it points to a current, authorized message in the retrieved top ten that supports the reviewed fact. Citation resolution checks that a link can be resolved. A supported fact can still carry an extraneous citation, which reduces precision.

The evaluator reports Recall@10, retrieval authorization rate, unsupported-answer rate, citation resolution, supported answer coverage, and abstention recall. It rejects unknown/duplicate case IDs, unknown response fields, stale or cross-account retrieval/citations, claims with no citations, wrong fact values, answers to gold abstain keys, and missing expected answers. The normalized claim annotations are a human review input; this harness does not infer entailment from arbitrary prose.

The evaluator's oracle test checks metric behavior only. Its 100% oracle smoke is not a model score. `intent-mail-vlf` remains open until an actual run over this held-out set records model identity/version, policy route, reviewed responses, metric report, and review evidence. A green evaluator unit test alone does not satisfy that gate.

## Local run on 2026-12-18

At revision `88f0770`, the five-case run used loopback Ollama with `qwen2.5:0.5b` (model ID `a8b0c5157701`). Search retrieved all six judged messages in the top ten. Of 33 retrieved messages, 32 were current and authorized. The remaining message was the superseded same-account revision in the stale-revision case. There were zero cross-account retrievals and zero remote request attempts.

All 11 model metadata requests succeeded. None of the 11 generation requests returned an HTTP response. Each case displayed the summary-unavailable fallback. Review found zero factual claims, zero of three answerable facts covered and zero of two required explicit abstentions. Unsupported-answer and citation-resolution rates have no denominator in this run. The scorer emits JSON `null` for unobserved rates.

A second local run used the same base model with two inference threads and a 4096-token context. Four of 11 generation requests returned HTTP 200. Two queries retrieved nothing, reducing recall to 3/6. The other three summaries were unavailable. All five outputs contained zero citations and zero factual claims, with no remote requests. This configuration also failed the answer coverage and abstention criteria.

## Source selection on 2026-12-19

At revision `2b7fa5a`, the synthetic runner measured the selection before the application checked quotes. With qwen2.5:0.5b and one CPU thread, all six relevant source messages reached the top ten. The five generations proposed 18 excerpts. Two excerpts named a retrieved message and one of those appeared verbatim in the named message. All five application responses withheld claims. The model itself returned a nonempty selection in every case. Earlier reports of correct abstentions describe the final application response.

An experimental decoder restricted IDs to the retrieved messages. All 19 proposed IDs then resolved and 17 excerpts matched text in their named message. The application returned seven claims across two questions. Only one claim identified the supported current meeting date; the others included a superseded date and unrelated material. The missing-amount question received three unsupported excerpts. We discarded the decoder change. Both runs used only the loopback model. The runner reports proposed, retrieved-source and verbatim-substring counts per case so citation accuracy and factual relevance can be reviewed separately.

## Neutral-subject rerun on 2026-12-19

The model runner now uses the same neutral subject for every candidate. Earlier subjects included a fixture message number that differed from the local citation ID. The runner also omits thread assignments previously derived from relevance judgments. The questions, bodies and scoring judgments are unchanged. The emitted input profile identifies the revised setup.

On the dev server the Qwen 2.5 1.5B model (digest `65ec06548149b04c096a120e4a6da9d4017ea809c91734ea5631e89f96ddc57b`, four inference threads) completed all five loopback generations with zero remote requests. Retrieval found all six relevant messages. Among 31 returned messages one was a superseded same-account message. The application served two excerpts on the renewal question. One correctly gave the date and the other cited an unrelated invoice. Both citations resolved. Coverage was 1/3 answerable facts and citation precision was 1/2. The application withheld claims on the two questions requiring abstention after rejecting the model's proposed excerpts. Removing the fixture IDs from subjects did not resolve the factual quality issue.

Reproduce the reviewed metrics with the following command.

```sh
node --import tsx tests/qualification/run-cited-summary-eval.ts tests/qualification/cited-summary-qwen15-neutral-reviewed.json
```
