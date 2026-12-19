# Per-account AI and client disclosure policy

Date: 2026-12-08. Implementation: `intent-mail-2sx`.

Existing implementation in source: schema 12 adds owner-managed disclosure
permissions, independent of access-token capabilities. No live account is opted
in by this migration. Missing or empty policies deny model content calls and
MCP, HTTP and Discord access. Malformed stored policies fail closed.

## What each permission means

| Permission | Required in addition to it | Effect |
| --- | --- | --- |
| `archive` | Account/provider authorization and application `read,sync` | Records personal/managed ownership and approval reference before ingestion |
| `exportsAllowed` | Application `export` | Allows export operations |
| `cloudProviders` | A valid account credential with `read,ai`, and provider credentials | Allows selected mail fields to the named model provider |
| `localModel` | `read,ai`, an installed model and an owner-operated local Ollama service | Allows inference through the exact approved loopback endpoint and model |
| `externalClients` | A valid credential with the capabilities needed by the operation | Allows account content and metadata to the named MCP, HTTP or Discord client surface |

Provider names are `openai`, `anthropic`, `vertex`, `groq`, and `cerebras`.
Client names are `mcp`, `http`, and `discord`. An API key or Google ADC alone
never enables a model. `ai` alone no longer authorizes cloud content disclosure.
These decisions are re-read at dispatch and after asynchronous work, including
retained Discord callbacks. Revoking policy during a call suppresses its result;
bytes already sent before revocation cannot be recalled.

A multi-account model request uses the intersection of every visible account's
policy. A trusted service operation can narrow to an authorized account first.
At external transport entry, **all accounts on the token** must permit that
client, even when a later request selects one account. Use separate tokens for
accounts with different disclosure choices. A remote caller cannot elevate
capabilities or edit policy through an MCP tool or HTTP route.

## Owner configuration

Run these commands on the archive server, against its private `INTENTMAIL_DB_PATH`.
The numeric account ID is explicit. Policies replace the complete previous
policy; omitted fields return to their deny defaults.

```bash
intentmail policy show 1
intentmail policy set 1 --file /private/intentmail/account-1-policy.json
```

For reads of an existing private archive, with no model use, exports, ingestion,
or external clients, the file is:

```json
{}
```

For an account whose owner approves MCP output to their agent and OpenAI content
calls, an example is:

```json
{
  "cloudProviders": ["openai"],
  "externalClients": ["mcp"],
  "localModel": null
}
```

This is an opt-in example, not a deployment default. Grant `ai` separately if
IntentMail itself should call a model. Ordinary MCP reads do not need `ai`, but
they do need the `mcp` disclosure permission. An agent can forward any returned
message, preview, attachment, context, count or analytics result to its own
cloud model. Local embeddings or a local IntentMail model do **not** prevent
that second disclosure. HTTP browser clients and Discord are separately opted
in for the same reason. Loopback binding is not a confidentiality guarantee for
the downstream client.

During an upgrade, existing MCP/HTTP/Discord sessions stop returning account
content until the local owner explicitly enables the intended client. Local CLI
archive reads continue to work. Schema 13 additionally requires explicit
`archive` approval before provider sync and `exportsAllowed` before exports;
OAuth accounts need profile consent. See [headless consent](286-DR-GUID-headless-account-consent.md).
Registration-only credentials have no existing account content to disclose;
after registration, issue an account credential and set that account's policy.

## Local inference

Example policy for a local CLI workflow:

```json
{
  "cloudProviders": [],
  "externalClients": [],
  "localModel": {
    "endpoint": "http://127.0.0.1:11434",
    "model": "llama3.2",
    "cloudDisabled": true
  }
}
```

The model must already be installed. Numeric `127.0.0.1` or `[::1]` endpoints
are accepted; DNS hosts, remote addresses, credentials, query strings and proxy
paths are rejected. The configured provider uses this policy endpoint/model,
not an old global `ollamaHost` setting. Auto routing tries approved local
inference first, then only explicitly approved, credentialed cloud providers.
Local failures cannot enable a cloud fallback.

`cloudDisabled: true` is the owner's assertion that the local service has cloud
features disabled. Ollama documents `OLLAMA_NO_CLOUD=1` or its
`disable_ollama_cloud` server setting; restart the service after changing it.
See the [official Ollama FAQ](https://docs.ollama.com/faq).
Before sending a prompt, IntentMail checks `/api/show` for nonempty local model
metadata and rejects remote-model/remote-host markers. It also rejects names
containing `cloud` and rechecks the exact policy model after the metadata probe.
Ollama's response fields are defined in its
[API types](https://github.com/ollama/ollama/blob/main/api/types.go).

This checks the application boundary, not the internals of an arbitrary service
listening on loopback. The owner must operate and trust that service. For a
host-level local-only guarantee, deny non-loopback network access for the model
service with the host's service/firewall controls and verify those controls on
that host. Such host deployment is separate from this source change; the
`cloudDisabled` field does not install a firewall or attest the running daemon.
Trusted OS-owner processes and local CLI output remain outside the remote-client
boundary. A user can deliberately copy their own output elsewhere.

## Dispatch and data minimization

All six model adapters use the shared policy. OpenAI-compatible and Anthropic
SDK calls use a guarded fetch with SDK retries disabled; router fallback is
explicit and revalidated. Vertex acquires ADC only after policy approval,
rechecks after authentication, then uses a guarded regional REST request. Its
[standard endpoint contract](https://docs.cloud.google.com/gemini-enterprise-agent-platform/reference/express-mode/api-reference)
is distinct from the unsupported express-mode endpoint.

Destinations and operation paths are pinned, query-string content is rejected,
redirects are disabled, and JSON request bodies are limited to 64 KiB. Approved
health checks also require policy and `ai`. Prompt builders select bounded
sender/subject/date/body fields; they do not serialize attachments, raw headers,
HTML, credentials or arbitrary record fields. Summary/search batches over 30
messages and reply threads over 10 messages fail explicitly. Model failures are
logged using the fixed diagnostic allowlist, not raw provider exceptions.

No network embedding service or model telemetry/tracing exporter exists in the
current source. Semantic retrieval currently uses model reranking. The guarded
transport also covers permitted embedding API paths, with default-deny tests;
that is a policy boundary, not a claim that an embedding feature is shipped.
Any future exporter or model adapter must use this boundary and add a denial
test before release. Existing analytics runs in its network-isolated worker;
client policy controls disclosure of its results and previews at the transport.

## Verification

`src/security/content-policy.test.ts` executes the real six model adapters with
synthetic canary mail and an intercepted network boundary: default denials for
all four content operations plus health checks, approved requests, mixed-account
intersection, policy changes during auth/fetch, fallback eligibility, local
model metadata and configuration changes, endpoint/body restrictions, and prompt
field selection. No production credentials or mail are used.

Real MCP stdio and HTTP tests prove default denial and immediate revocation.
Synthetic Discord interactions prove denial before fetch/reply and retained
callback revocation. Real CLI subprocesses verify policy persistence, replacement
and validation. The synthetic TLS IMAP suite verifies collection continues with
an empty disclosure policy. Analytics OS/network-isolation tests remain required.
Run `npm run lint`, `npm run typecheck`, `npm run test:cov`, `npm run build` and
`npm run build:web`; publication evidence belongs in the Bead, not in an assumed
claim that this guide means the account or production host has been configured.

## Local semantic search

Add a `localEmbedding` field to the selected account's policy to use the pinned `all-minilm:latest` model for semantic search. The object takes `endpoint`, `model`, and `cloudDisabled` as in the local inference example. The generation model can be configured independently. The semantic search tool requires a grant with read and AI capabilities. Select the account explicitly when searching with a multi-account grant.

On first search, IntentMail embeds the subject and beginning of the plain-text body of the account's archived messages in batches. Later searches embed new and edited mail. Subject, body, and account changes invalidate cached vectors, and deleting a message removes its vector. The SQLite archive includes these derived vectors in snapshots. Search combines the account's full-text and nearest-vector results using reciprocal rank fusion. Returned scores are relative to the top result for the query. The first search can take longer while it builds the index.

Run `intentmail archive rebuild-embeddings <accountId>` with the account's read/AI grant to re-embed existing archive rows. Each successful batch replaces its vectors after checking that the message content still matches. A failed batch retains its earlier vectors. Rerun the command after a local model interruption. The JSON result includes the count of indexed messages and the pinned model digest.
