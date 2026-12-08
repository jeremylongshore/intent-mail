# Dependency security qualification — 2026-12-08

**Existing:** the complete npm lockfile audit moved from 35 package findings
(2 critical, 10 high, 22 moderate, 1 low) to **zero at every severity**.
This evidence covers dependency advisories and the compatibility changes below;
it does not qualify the remaining account authorization, rendering, egress,
provider conformance or release-pilot work. Bead: `intent-mail-suj`.

## Evidence and scope reconciliation

- [Manifest](manifest.json): lockfile digest, baseline commit, tool versions and artifact hashes.
- [Before audit](npm-before.json) and [after audit](npm-after.json): complete npm receipts, including transitive findings and advisory identifiers.
- [Advisory paths](advisory-paths.json): all 35 package records, direct/transitive status, installed versions/paths, shortest dependency chain, installation scope and replacement/removal evidence.
- [GitHub reconciliation](github-reconciliation.json): all 42 open alerts captured before this change, their 36 unique GHSA IDs, ranges, manifest scope, fixed versions and before/after lockfile matches.
- [CycloneDX SBOM](sbom.cdx.json.gz): gzip-compressed npm-generated CycloneDX 1.5 inventory with 929 components, including optional platform packages. Decode with `gzip -dc sbom.cdx.json.gz`.

The GitHub snapshot and npm audit count different things. GitHub has one alert
per advisory/dependency/manifest record, including duplicate package.json and
lockfile entries. npm groups advisories and vulnerable dependents by package.
Only seven captured GitHub alert records still matched a version in the baseline
lockfile; none match the replacement lockfile. This comparison normalizes
GitHub's comma-separated range constraints before evaluating them. Some direct
manifest floors were also old despite patched lockfile resolutions; SDK, Zod
and YAML floors now reflect the tested versions. Remote alert state is a
separate provider observation, not inferred from these range checks. After the
implementation push, GitHub still returned 42 open alerts; the independent npm
and OSV jobs both completed with zero findings. No alert
was dismissed, ignored or manually marked fixed.

## Reachability and remediation

“Production-installed” in the machine-readable receipt describes npm scope,
not proof that the application calls that package's vulnerable function.

| Path / affected packages | Reachability assessment | Resolution |
| --- | --- | --- |
| MCP SDK → cross-spawn, Express → proxy-addr/body-parser | SDK dependencies are installed for production; this app exposes the SDK's stdio server and its own Node HTTP server, not Express proxy-trust configuration. cross-spawn's reported injection paths require Windows, unlike the tested Linux server. Tooling also uses cross-spawn. | Compatible updates to cross-spawn 7.1.2, proxy-addr 2.0.8 and body-parser 2.4.0; no Windows exploitability claim. |
| OpenAI/Discord/Ink → undici/ws | HTTP/TLS and WebSocket code can run in enabled integrations. | undici 6.29.2 and ws 8.23.1; local trusted/untrusted TLS regression check. |
| Puppeteer → chromium-bidi → Zod 3 | No source, script or test imports Puppeteer. Its unused browser dependency retained the vulnerable nested Zod despite the safe root Zod. | Remove Puppeteer and its browser chain. Root Zod remains 4.6.7. |
| Legacy duckdb → node-pre-gyp/node-gyp → tar/build helpers | Native installation parses downloaded archives; this is build/install reachability, not mail attachment extraction. tar 8 is **not** a drop-in replacement: it removes Node streams and changes extraction APIs. | Replace the legacy driver with `@duckdb/node-api` **1.4.4-r.4**, preserving the 1.4.4 engine/file format. Prebuilt binding packages remove the node-gyp/tar chain and its old overrides entirely. |
| ESLint/TypeScript-ESLint/Stryker/filelist → minimatch/brace-expansion; Workbox → glob | Build/development pattern matching over source and asset files. Runtime mail is not supplied to these matchers. | Reviewed minimatch 11.0.11 override replaces the obsolete global 9.x pin; Workbox alone uses glob 14.0.8. Existing named matcher, `Minimatch`, `match` and `globSync` APIs are exercised by lint, Stryker, explicit pattern tests and the PWA build. No broad `npm audit fix --force` or unrelated major upgrades. |
| PostCSS/magicast → source-map-js; PWA → terser/serialize-javascript | Build-time transformation and source-map processing, including dependency content. | source-map-js 1.3.0, terser 5.51.4, serialize-javascript 7.1.5. |
| SDK → Hono/node-server/fast-uri; qs and ip-address transitives | Potential HTTP parsing/validation or proxy utilities in installed integrations; no application use of the cited Hono static-file middleware or ip-address allowlist checks was found. | Compatible Hono 4.13.24, node-server 2.1.11, fast-uri 3.1.9 and qs 6.17.1 updates; unused browser-only ip-address removed with Puppeteer. |
| Unused imap, reacord, resend | No imports; the Discord adapter uses discord.js directly. Reacord pulled a React 18 reconciler into the React 19 tree and made `npm ls` fail. | Remove unused dependencies; clean installed dependency graph. |

## Driver and runtime compatibility

`initDuckDB`, `getDuckDB` and `closeDuckDB` now return promises. All internal
callers await initialization and shutdown. The manager awaits schema creation,
serializes statements and complete transactions, binds typed arrays (including
empty labels), dates and binary values, and destroys prepared statements.
A failed initialization can be retried. Private path/ownership/creation-mask
checks remain in force before opening the database or its temporary directory.

The committed synthetic fixture was produced with the actual legacy
`duckdb@1.4.4` package in a separate temporary installation. Its frozen schema
and regeneration script are under `tests/fixtures/`; the temporary legacy
installation was removed afterward. Tests read the existing file, preserve
Unicode, dates, arrays, flags and attachments, write through Neo, close and
reopen it. The engine remains v1.4.4. No live archive or analytics file was
migrated during this work.

The declared Node 20 support was already inconsistent with installed tools.
`engines.node` now requires `^22.18.0 || >=24.11.0`, and `.npmrc` enforces it.
CI/release and the verified container use Node **22.23.1**. The container uses
Debian/glibc because this pinned Neo release does not publish musl binaries.
It builds native modules once, prunes development dependencies without rerunning
installation hooks, and runs as uid 1000. This also fixes the former production
install attempting to invoke the omitted Husky dev dependency.

Stryker now copies only source/tests and required configuration into its sandbox;
it does not copy `.env`, Beads sockets or local document directories. Its Vitest
pool uses processes because private-file creation requires `process.umask`,
which cannot be changed from a worker thread. Mutation thresholds are unchanged.

## Validation

- Clean `npm ci --no-audit --no-fund` and `npm ls --all --json` passed on Node 22.23.1/npm 12.0.1. npm left two nonessential install scripts disabled (`@google/genai`'s no-op and protobufjs); native SQLite/keytar/esbuild and all required runtime checks succeeded.
- `npm audit --json`: zero findings; complete lockfile including development/optional packages. No audit exception list.
- `npm run lint`: zero errors, 33 pre-existing warnings. Typecheck passed.
- `npm run test:cov`: **335 passed, 3 skipped**. Coverage: statements 68.31%, branches 62.26%, functions 67.14%, lines 68.32%; unchanged floors pass.
- `npm run build` and `npm run build:web`: passed; five PWA precache entries. A focused Workbox test excludes private assets even when the parent path contains braces.
- `npm run test:mutation -- --dryRunOnly`: instrumented four files/650 candidates; the 108 selected tests passed. This is toolchain compatibility evidence, not a new mutation score.
- Docker build passed. An offline (`--network none`), non-root runtime smoke applied all eight SQLite migrations, opened DuckDB v1.4.4, round-tripped a synthetic row through Parquet and loaded keytar.

The Security workflow now has a blocking full-lockfile npm audit at the **low**
threshold and emits an SBOM. The independent OSV job is also blocking after its remote scan of all 929
packages returned "No issues found" with exit code 0. No dependency
finding remains in the captured npm inventory or in the captured GitHub ranges
applied to the new lockfile. New findings or unreachable audit services fail the
new check; the archive release still needs its other Beads and pilot evidence.

## Reproduce

```sh
npm ci
npm ls --all --json
npm audit --package-lock-only --json
npm sbom --package-lock-only --sbom-format cyclonedx > sbom.cdx.json
npm run lint
npm run typecheck
npm run test:cov
npm run build
npm run build:web
npm run test:mutation -- --dryRunOnly
docker build -t intentmail-security-check:local .
```

Upstream references: [tar 8 migration](https://github.com/isaacs/node-tar/releases/tag/v8.0.0),
[DuckDB Neo](https://github.com/duckdb/duckdb-node-neo),
[minimatch escaping advisory](https://github.com/advisories/GHSA-c859-jr93-m5j4),
[Zod constrained-collection advisory](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5).
The complete advisory URLs, rather than only these examples, are in the receipts.

## Remote qualification

Implementation commit: `de702bf2551b02a1d2efdc42b7e39b6242f791f0`.
[Security run 48027358154](https://github.com/jeremylongshore/intent-mail/actions/runs/48027358154)
passed all three jobs, including the actual OSV scan step (not just its enclosing
job). The former OSV continue-on-error exception was removed after observing
that clean scan. [CI run 48027358079](https://github.com/jeremylongshore/intent-mail/actions/runs/48027358079)
provides the remote install, lint, type, coverage and build evidence.
