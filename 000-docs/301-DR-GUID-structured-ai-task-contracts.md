# Structured AI task contracts

Status: Implemented and locally qualified. Publication evidence is recorded in
`intent-mail-93v.1`. The broader mail programme remains in development.

## Problem and behavior

Structured summaries, triage and compose helpers previously placed application
instructions inside synthetic email bodies and called the general summary API.
That provider API shortened each body to 500 characters and requested a prose
summary. Structured drafts and semantic search similarly wrapped JSON instructions
in a general drafting prompt with an 8,000-character context cutoff. These paths
could lose both the requested output schema and later source content.

`AIProvider.runTask` and `MultiProviderRouter.runTask` now accept a discriminated,
runtime-validated task request. An application-owned catalog supplies instructions
and the output schema. Email, draft text, queries, retrieved context, preferences
and model-derived search parameters are separately JSON-encoded as untrusted data.
Neither a mail sender named `system` nor a special subject can select an instruction
role. Unknown task kinds, extra role/instruction fields and oversized inputs fail
before model transport.

The same Zod response contracts generate the schemas shown to the model and parse
its response. OpenAI, Groq and Cerebras receive separate system/user messages;
Anthropic receives a system field and user message; Vertex receives a system
instruction and user content; Ollama receives separate system and prompt fields.
No tool definitions or model-directed command dispatch are introduced.

## Coverage and bounds

| Feature | Explicit task/data behavior |
| --- | --- |
| Single summary and triage | Selected mail fields, up to 3,000 body characters; truncation indicated |
| Thread summary | At most 30 messages, up to 1,000 body characters each; no silent message omission |
| Completion | Draft plus cursor position; optional reply body limited to 1,500 characters |
| Grammar, subject, greeting, closing, tone, inline | Individual task contracts with only the required context fields |
| Structured draft and quick reply | Selected intent/tone/content; reply bodies up to 2,000 characters; last three context messages with an omission indicator |
| Draft improvement | Draft, desired tone and validated focus areas |
| Semantic query parsing | Query plus current date; structured filters remain data |
| Semantic ranking | Every selected candidate in batches of ten, with up to 500 body characters per candidate |

Draft/compose text and additional draft context are limited to 12,000 characters;
queries to 1,000; prioritization preferences to 4,000. Longer drafts are rejected
for model processing rather than silently changing correction offsets. The encoded
system/user envelope is bounded at 48,000 bytes, including JSON escaping, beneath
the transport's existing 65,536-byte request limit. Task output is capped at 2,000
tokens through each provider's request field. Ollama uses the documented
[`options.num_predict` generation limit](https://docs.ollama.com/modelfile) with its
[separate system and prompt fields](https://docs.ollama.com/api/generate).

Ranking retains the existing candidate cap of 100, so a large query can make ten
sequential ranking calls after query parsing. Results are deduplicated within each
batch, filtered to supplied IDs and sorted across batches. Invalid batch output or
transport failure uses the existing explicitly labeled keyword fallback. Candidate
selection and account authorization still happen before mail reaches a model.

Existing public plain-text provider methods remain available for their original
purpose. Custom `AIProvider` implementations must now implement `runTask` too;
there is deliberately no fallback that hides a structured task inside a fake email.
The exported draft prompt formatter remains a text compatibility helper; production
structured callers use separate roles through `runTask`.

## Permissions, failure handling and limits of evidence

The task path uses the existing provider router and transport. Account-scoped
read/AI capabilities, per-account egress policy, eligible-provider fallback,
redirect denial, deadlines, local-model checks and post-response revocation checks
remain in force. No new cloud permission is granted by installing the change.

Malformed model JSON keeps the existing honest parser fallbacks. A draft returned
as plain text is marked as an unstructured response with reduced confidence.
Model instructions and parsed action suggestions remain data: they cannot grant
send/write/export capabilities or introduce a shell tool.

Existing cached digest results retain their prior outputs. Use the existing
`mail_daily_digest` option `useCache: false` to request fresh computation; that
option bypasses both cache reads and cache writes. This change does not silently
rewrite stored summaries or contact a provider during installation.

Request-fidelity tests establish what the application transmits, not the accuracy
of any particular model. The configured model's context capacity and output
quality still require the programme's evaluation and pilot gates. No live model
credentials, live mail or owner data are used in this qualification.

## Verification

`src/security/application-task.test.ts` runs all 15 catalogued tasks through each
of the six actual SDK/REST adapters, substituting only credentials and the
network/model responses. It verifies preserved content after the former cutoff,
separate instruction/data fields, response schemas, request/output bounds and
deadline signals. It also runs the real feature helpers and router, checks a
27-message ranking across three batches, exercises policy withdrawal and token
revocation, and rejects a cross-account message before dispatch.

`authorized-ai.test.ts` retains the malicious-model capability-denial matrix,
fallback cases and per-feature account isolation. `content-policy.test.ts` adds
the new operation to all six providers' default-denial matrix.

```sh
VITEST_MAX_WORKERS=1 npx vitest run src/security/application-task.test.ts src/security/authorized-ai.test.ts src/security/content-policy.test.ts
```

Full-suite, build and exact-source CI evidence belongs to the Bead's publication
receipt. This guide does not declare the broader product release complete.

Local validation on 2026-12-08: 81 focused tests passed; the full suite passed
982 tests with 9 skipped. Coverage was 82.63% statements, 76.80% branches, 85.75%
functions and 84.35% lines, with existing thresholds unchanged. Lint had zero
errors and 20 existing warnings; TypeScript checking and server/web builds passed.
