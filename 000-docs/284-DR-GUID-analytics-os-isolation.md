# Analytics execution boundary

Status: Existing implementation, qualified with synthetic fixtures. Beads:
`intent-mail-83f.2` (OS boundary), `intent-mail-83f.1` (request attribution).

## Why the boundary changed

DuckDB runs native code with its host process's privileges. Its
[security model](https://www.duckdb.org/security) and
[hardening guidance](https://duckdb.org/docs/stable/operations_manual/securing_duckdb/overview),
checked 2026-12-08, call for OS isolation when SQL is untrusted. Engine settings
alone are insufficient as the application security boundary.

IntentMail previously prepared caller SQL in its credential-bearing process using
a fresh account-only database with external access and extension loading disabled.
The new implementation retains those restrictions inside a disposable worker.
The main process extracts only authorized metadata and checks the grant again
before releasing the worker's result. Credentials, message bodies, raw headers,
other accounts and the SQLite file never enter the worker.

## Install and package

Supported execution environment: Linux with working unprivileged user namespaces,
`/usr/bin/bwrap` (bubblewrap), `/usr/bin/prlimit` (util-linux), `/usr/bin/ldd`
(glibc's dependency inspector), and the project's supported Node version.
The qualified target is Debian/Ubuntu with glibc on Linux x64; the native package
also supplies Linux arm64, which is not yet qualified by this CI job.
On Debian/Ubuntu the packages are `bubblewrap util-linux libc-bin`.
Host security policy must allow bubblewrap's namespace creation; an installed binary
alone is not proof. No host policy is weakened automatically. Other platforms or
denied namespaces return `ANALYTICS_ISOLATION_UNAVAILABLE`, with no in-process fallback.
The existing predefined summaries and archive searches do not use arbitrary SQL
and do not acquire this dependency.

`npm run build` includes `dist/analytics/isolated-worker.js` and `schema.js` in the
published package. `npm test` and `npm run test:cov` compile those files before
testing. For a direct `npx vitest` run, first run `npm run build:analytics`.
Tests use the same compiled worker artifact as installation, not a mock engine.
The network fixture runs inside the worker's existing namespace alongside the
production engine, so host discovery cannot reach its listener. A successful HTTP
positive control proves the listener is reachable before 20 denied native queries;
the fixture counts every TCP connection, including malformed HTTP, with no exemptions. The rest of the
suite uses normal Vitest processes. Rebuild after worker/schema edits during watch mode.
The CI workflow installs the OS dependencies and runs the actual boundary tests.

The runner mounts the current Node executable, individually resolved shared libraries,
worker/schema and the required JavaScript/native files from three installed DuckDB
runtime packages read-only. Dependency discovery invokes trusted installed binaries
through `ldd`, with a clean environment and a five-second limit per binary (three
binaries); it does not execute user-selected files. It does
not mount the repository, home directory, archive, key files, host `/proc`, host
`/tmp` or host Unix sockets. The worker gets fresh network, PID, mount and other
namespaces, no capabilities, a fresh session and only fixed PATH/HOME/TZ values.
Input goes through stdin, never argv or files. Native errors and stderr are not
returned or retained; the worker emits fixed error categories.

## Resource and failure behavior

| Boundary | Enforced limit |
| --- | --- |
| Main-process concurrency | Two workers |
| Snapshot extraction | Five seconds, 64 MiB JSON maximum including request envelope |
| Query | 20,000 UTF-8 bytes; single SELECT without parameters; CTEs supported |
| Native engine | 128 MB memory setting, one thread, disk spill disabled |
| Worker process | 2 GiB address space, 128 MiB JS heap, 10 seconds CPU |
| Worker lifetime | Parent kills after 12 seconds including startup/loading |
| Files/processes | 64 descriptors, 64 processes; no core dumps; 8 MiB per file |
| Scratch | Private 16 MiB tmpfs; root and device mounts read-only |
| Result | At most 1,000 rows, 2 MiB; parent independently bounds stdout |

An engine interrupt is a five-second query budget; the independent parent deadline
also covers unresponsive native execution. Linux PID namespace teardown and
bubblewrap's parent-death handling contain child lifetime. Exceeding a limit fails
the request, without a partial aggregate. A worker crash does not crash the server.
Big integers remain decimal strings. UTF-8 input is decoded after complete bounded
buffer collection to preserve multi-byte characters across pipe chunks.

This is an OS boundary against code inside the worker, not against the trusted OS
owner/root, a compromised kernel or changed installed application binaries. System
library files and selected runtime package files are intentionally readable. Metadata
for the selected account is deliberately available to the query. No claim of
protection against all kernel exploits or a full host denial of service is made.

## Qualification and unresolved observation

`src/analytics/sandbox.test.ts` executes arbitrary JavaScript behind the same
boundary, independently of DuckDB configuration. It checks host secret files,
parent `/proc`, inherited environment, host loopback access, differing network
namespaces, read-only mounts and actual resource limits. It also exercises
timeout, oversized stdout, startup failure, worker abort and subsequent recovery.
`src/security/storage-scope.test.ts` verifies real SQL, account isolation, private
file/extension rejection, result budgets, revocation after dispatch and concurrency.

The instrumented failure reproduced as two `GET /` requests with user agent
`Go-http-client/1.1`, while the query targeted a random UUID CSV path. A subsequent
45-second passive listener, importing no SQL engine, observed the same requests.
Socket-owner correlation (`ss -tnpH`) identified `moshi-hook`, the host's discovery
process, as the client. It probed both 127.0.0.1 and 127.0.0.2. Changing the loopback
alias would therefore not fix the interference. The historical single request had
no metadata, so its exact retrospective identity is not provable; the reproduced
assertion failure is attributable to host discovery traffic.

Sanitized observation receipt (2026-12-08; no mailbox content involved):

| Observation | Evidence |
| --- | --- |
| Concurrent suite reproduction | Attempt 11; two requests at approximately 11.47 seconds; both `GET /`, `Go-http-client/1.1` |
| Requested SQL resource | Random per-run UUID path ending `/mail.csv`, distinct from `/` |
| Passive 45-second control | No SQL/engine imports; two requests to 127.0.0.1, one to 127.0.0.2 |
| Socket correlation | `ss -tnpH` matched each client peer port to the existing `moshi-hook` process |
| Executable confirmation | `/proc/<client-pid>/exe` resolved to the installed `moshi-hook` binary |

Ports, process IDs and the operator's home path are omitted from this public
receipt; they are ephemeral host details, not required to reproduce the diagnosis.

The network fixture now runs inside the existing worker namespace, isolating its
listener from host discovery without requiring nested user namespaces. The assertion
counts **every** TCP connection to the HTTP fixture, including unrelated paths, without
method/path/user-agent exemptions. Bounded metadata remains in failure messages.
A focused syscall-traced run of the original engine path passed 20 attempts;
tracing the entire suite introduced unrelated deadlines and is not cited as a
passing qualification. Final qualification uses concurrent normal-speed tests,
exercising 20 real native queries in the isolated fixture plus file, extension,
account and resource-denial checks. Neither the probe diagnosis nor green tests
replace the separate OS boundary for hostile SQL.

## Cancellation lifecycle correction (2026-12-08)

`intent-mail-293` records an early-cancellation race discovered by the mandatory
commit gate while implementing disclosure policy. Killing only the outer
bubblewrap supervisor could orphan its child and leave the output pipes open;
a longer test timeout did not resolve it. This matches the upstream
[bubblewrap startup race](https://github.com/containers/bubblewrap/issues/633).

The application now launches the outer supervisor in a dedicated session and
process group (`spawn` with `detached: true`). It omits bubblewrap's additional
inner `--new-session` so the namespace init remains in that owned group.
Timeout/output overflow kills the whole group, including namespace init; the
kernel then terminates its namespace descendants, including workers that create
another process group. `--unshare-all`, `--die-with-parent`, all mount/capability
restrictions and resource limits remain enabled. Stdio remains pipes, with no
inherited controlling terminal.

Regression probes repeat startup cancellation at 1–300 ms, inspect only uniquely
marked synthetic processes, prove cleanup of a worker-spawned detached child,
and run a healthy query afterward. The existing output-overflow, crash and
network/filesystem isolation tests remain required. This addresses application
cancellation; abrupt host-process death still uses bubblewrap's parent-death
mechanism and host service supervision.
