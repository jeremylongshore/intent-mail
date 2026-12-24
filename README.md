# IntentMail

<!-- intent-select-partner:start -->
<p><a href="https://intentsolutions.io/"><img src="https://raw.githubusercontent.com/intent-solutions-io/.github/b82af5d3e7951d85e39ea9e65cc24ee8278722a7/assets/brand/claude-select-partner.svg" alt="Intent Solutions: Claude Partner Network Select Services Partner" width="300" height="95" /></a></p>

Intent Solutions is a Claude Partner Network Select Services Partner.
<!-- intent-select-partner:end -->

Multi-surface email platform with MCP server, Discord bot, and web dashboard. AI-powered email management with team collaboration features.

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/U5S225PTME)

[Master build blueprint and release criteria](000-docs/308-PP-PROD-master-build-blueprint.md)

## What This Is

A complete email management platform:
- **MCP Server**: 57 tools for account-scoped mail access across IMAP, Gmail and Outlook
- **Claude Code plugin**: install once for the `email-checkin`,
  `email-triage-actions`, and `email-project-context` skills (see below)
- **Discord Bot**: Slash commands for inbox management
- **Web Dashboard**: React/PWA for browser-based access
- **Team Collaboration**: Shared inboxes, assignments, analytics
- **AI Features**: Daily-digest, smart drafts, semantic search, inbox triage

---

## Status

**v0.5.1**

**Implemented:**
- Gmail connector (OAuth, History API delta sync)
- Outlook connector (OAuth PKCE, Microsoft Graph delta sync, flag/move/folders,
  attachment extraction, delta-poll "watch")
- 57 MCP tools with a local-cache rules engine and rule-execution rollback
- AI daily-digest + live-artifact daily-review surface
- OAuth tokens encrypted at rest (AES-256-GCM)
- Discord bot with slash commands
- Web dashboard with PWA support
- Team collaboration (shared inboxes, assignments)
- AI features (drafts, semantic search, triage)

**Not done:**
- Integration tests against a live mailbox (gated suite)
- Production deployment validation

---

## Use as a Claude Code plugin

IntentMail ships as a self-hosted Claude Code plugin: *you* hold the OAuth
token, and the database and full-text index stay on your machine. Model calls and
MCP/HTTP/Discord content access require explicit per-account disclosure permission,
in addition to credential capabilities. Cloud models are disabled by default.
MCP output consumed by a cloud agent can leave the host even when IntentMail uses
a local model. See the [disclosure policy guide](000-docs/285-DR-GUID-account-disclosure-policy.md).

```bash
git clone https://github.com/jeremylongshore/intent-mail
cd intent-mail
npm ci && npm run build   # build dist/ (the MCP server entry)
```

The plugin manifest is `.claude-plugin/plugin.json`; it wires the local
`intentmail` MCP server over stdio (`node bin/intentmail.js serve`), so its
tools resolve as `mcp__intentmail__mail_*`. It bundles three skills:

| Skill | What it does |
| --- | --- |
| `email-checkin` | Read-only daily digest — sync, triage (P1–P4 + "why"), summarize long threads, group, surface high-priority / needs-response. |
| `email-triage-actions` | Plans and confirms immediate provider archive/flag/move actions, generates draft text without sending, and stages local-cache deletions without claiming provider deletion. |
| `email-project-context` | Reads `context/projects.md` and turns schema-supported intent into previewed local-cache rules; unsupported priority/provider automation remains explicit. |

Provision a private key with `intentmail keys create --file /private/intentmail/master.key`
and configure `INTENTMAIL_MASTER_KEY_FILE` (see `.env.example`). Missing keys never
regenerate automatically. The [credential lifecycle guide](000-docs/283-DR-GUID-credential-lifecycle-runtime.md)
covers rotation, key escrow and unattended service ownership. MCP and mailbox CLI commands require a private credential file configured
with `INTENTMAIL_ACCESS_TOKEN_FILE`. Follow the
[account access guide](000-docs/281-DR-GUID-account-access-credentials.md) to issue
an account-scoped credential; AI, sync and mailbox writes require separate
capabilities. CLI reads use the local archive; Discord additionally requires a
private binding from each Discord user to an account and credential file. Enable
the intended external client with `intentmail policy set <accountId> --file <policy.json>`;
existing accounts default to local CLI access until explicitly opted in.

Arbitrary analytics SQL requires Linux, `bubblewrap`, and `util-linux` with working
user namespaces. It runs in a separate worker with no host network or archive/key
mounts and fails closed if isolation is unavailable. Build the worker with
`npm run build` (tests build it automatically). See the
[analytics isolation guide](000-docs/284-DR-GUID-analytics-os-isolation.md).

---

## Quick Start (Development)

For a generic IMAP server such as MXroute, use the [IMAP configuration guide](000-docs/277-DR-GUID-generic-imap-configuration.md).
The connector supports trusted TLS, SOPS secret references and read-only access.
Use the [incremental archive commands](000-docs/278-DR-GUID-incremental-imap-archive.md) to collect selected IMAP folders into private SQLite storage. See [folder coverage and reconciliation](000-docs/289-DR-GUID-complete-imap-folders.md) for selection, flags, deletions and recovery.

The [hands-on operator comparison](000-docs/290-RA-ANLY-private-mail-operator-comparison.md) tests IntentMail, Himalaya/Neverest and Mail Archiver against the same synthetic mail, including original export, scoped MCP access and restore. It records current gaps and the build-versus-integration decision.

Sync uses [bounded Gmail throttle handling](000-docs/295-DR-GUID-gmail-throttle-deadlines.md), [bounded HTTP retries](000-docs/291-DR-GUID-bounded-provider-retries.md), [durable account leases](000-docs/292-DR-GUID-sync-leases-and-fencing.md), and a [fair admission queue](000-docs/293-DR-GUID-fair-sync-queue-and-daemon.md) to limit workers and reject stale cursor writes after cancellation or takeover. Malformed messages enter [durable quarantine with scoped inspection and explicit retry](000-docs/294-DR-GUID-failed-message-quarantine.md); account failures use [durable backoff, credential recovery and scoped resume](000-docs/296-DR-GUID-account-failure-recovery.md).
Native IMAP, Gmail and Graph sync preserve [original MIME and attachment bytes](000-docs/297-DR-GUID-preserved-mail-originals.md), with verified hashes, explicit availability and scoped CLI/MCP retrieval. Production soak, portable export and disaster-recovery qualification remain in development.

Use `intentmail doctor <accountId>` (alias `status`) or `mail_health` for [account coverage, durable sync freshness, capacity and recovery evidence](000-docs/299-DR-GUID-archive-health.md). Reports are read-only JSON with fixed diagnostic codes and no mail content. Missing backup or restore evidence remains unverified.

Use `intentmail archive preview <emailId>`, `mail_preview`, or the web archive's preview for [sanitized mail presentation](000-docs/300-DR-GUID-hostile-mail-boundaries.md). External resources stay blocked, attachment previews show metadata only, and external links require an explicit open.

[Structured AI task contracts](000-docs/301-DR-GUID-structured-ai-task-contracts.md) keep application instructions and response schemas separate from untrusted mail, draft text and search context, with bounded requests and the existing account disclosure policy.

[Archive retention, disconnect and purge](000-docs/302-DR-GUID-archive-retention-and-disconnect.md) describes stopping collection while retaining local mail, resuming after credential renewal, and explicitly previewing and confirming local purge with separate `purge` authority. Interrupted cleanup is resumable; provider mail and separately retained backups/exports remain unchanged.
[Consistent private archive snapshots](000-docs/303-DR-GUID-consistent-private-archive-snapshots.md) documents `intentmail archive snapshot`, integrity and hash manifests, incomplete snapshot handling, and the distinction between local staging and configured encrypted offsite coverage.

[Provider qualification](000-docs/303-DR-GUID-provider-qualification.md) documents the shared synthetic replay, process-crash recovery checks, provider write-call assertions and optional consented live smoke with private receipts.

[Duplicate and thread grouping](000-docs/298-DR-GUID-message-grouping.md) explains source-preserving display relationships, account-scoped membership and reversible preferences. The grouping workstream remains in development while legacy Graph identity-collision recovery is completed.

### Prerequisites

```bash
node --version  # Node 22.18+ within v22, or 24.11+
npm --version   # v10 or higher
```

### 1. Clone and Install

```bash
git clone https://github.com/jeremylongshore/intent-mail.git
cd intent-mail
npm install
```

### 2. Set Up Gmail OAuth (One-Time)

**Create OAuth credentials:**

1. Go to [Google Cloud Console](https://console.cloud.google.com/apis/credentials)
2. Create a new project (or use existing)
3. Enable **Gmail API**: https://console.cloud.google.com/apis/library/gmail.googleapis.com
4. Create **OAuth 2.0 Client ID**:
   - Application type: **Web application**
   - Authorized redirect URIs: `http://127.0.0.1:3000/oauth/callback`
5. Copy the **Client ID** and **Client Secret**

**Configure environment:**

```bash
cp .env.example .env
# Edit .env and add your credentials:
```

```bash
# .env
GMAIL_CLIENT_ID=your-client-id.apps.googleusercontent.com
GMAIL_CLIENT_SECRET=your-client-secret
GMAIL_REDIRECT_URI=http://127.0.0.1:3000/oauth/callback
```

**Set up OAuth consent screen** (required by Google):
1. Go to: https://console.cloud.google.com/apis/credentials/consent
2. Choose **External** (unless you have Google Workspace)
3. Fill in app name: `IntentMail Dev`
4. Add your email as a test user
5. Click **Save**

### 3. Build and Run

```bash
# Build TypeScript
npm run build

# For a new archive, issue a registration-only credential as the local owner.
# For existing accounts, issue a read credential as shown in the access guide.
node bin/intentmail.js access issue --label registration --accounts '' \
  --capabilities manage-accounts --days 1 \
  --file "$HOME/.intentmail/credentials/registration.token"
export INTENTMAIL_ACCESS_TOKEN_FILE="$HOME/.intentmail/credentials/registration.token"

# Start MCP server
npm start
```

You should see:
```
Database initialized at /home/your-user/.local/share/intentmail/intentmail.db
intentmail-mcp-server v0.5.1 started successfully
Listening on stdio...
```

### 4. Connect to Claude Desktop

Add to `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "intentmail": {
      "command": "node",
      "args": ["<absolute-path-to-intent-mail>/dist/index.js"],
      "env": {
        "INTENTMAIL_ACCESS_TOKEN_FILE": "<absolute-private-credential-file>"
      }
    }
  }
}
```

Replace `<absolute-path-to-intent-mail>` with the full path where you cloned the repository (e.g., `/Users/you/projects/intent-mail` on macOS, `/home/you/intent-mail` on Linux).

Replace `<absolute-private-credential-file>` with the credential path created
above. Registration-only credentials discover only account registration tools.

### 5. Authorize Gmail

In Claude Desktop:
```
Use mail_auth_start with provider: gmail
```

Open the returned `authUrl`, then poll `mail_auth_complete` with its `sessionId`.
The default `archive` profile requests read-only mail scopes. For a laptop browser
while using SSH, follow the [headless consent guide](000-docs/286-DR-GUID-headless-account-consent.md).
Record the resulting account ID. As the local owner,
issue a separate read credential for that ID and update the MCP credential-file
path. Record explicit `archive` approval before syncing, including for IMAP;
existing OAuth accounts require fresh consent evidence after upgrading. Explicitly enable `mcp` in that account's disclosure policy before reading
mail through the agent. Revoke the registration credential when setup is complete. Use the
[account access guide](000-docs/281-DR-GUID-account-access-credentials.md) for
capability selection, revocation and the private web workflow.

---

## MCP Tools (45 Total)

### Authentication & Accounts
- `health_check` - Server liveness and compiled capabilities
- `mail_health` - Account coverage, freshness, capacity and reported recovery evidence
- `mail_auth_start` / `mail_auth_complete` - OAuth flow (Gmail/Outlook)
- `mail_list_accounts` - List connected accounts

### Email Operations
- `mail_sync` / `mail_sync_stats` - Delta sync + statistics
- `mail_search` / `mail_semantic_search` / `mail_parse_query` - Search
- `mail_get_thread` - Thread with all messages and sanitized, bounded HTML
- `mail_preview` - Local plain-text/sanitized preview with blocked resources and attachment metadata only
- `mail_send` - Send mail; `mail_draft` / `mail_compose_suggest` generate text

### Daily Review & AI
- `mail_daily_digest` - Structured daily-review payload (stats, priority groups, why)
- `mail_triage` - Per-email P1–P4 priority + action + why + deadline
- `mail_summarize` - Long-thread / message summaries
- `mail_list_contexts` - List `@project:`/`@client:` context handles (context injection)

### Provider-routed actions
- `mail_action` - Consolidated op: mark_read / archive / flag / move / stage_delete / unsubscribe
- `mail_flag` - Flag / unflag (Outlook flag, Gmail STARRED)
- `mail_move` - Move to folder (Outlook) / relabel (Gmail)
- `mail_list_folders` - Folders (Outlook) / labels (Gmail)
- `mail_list_labels` - Provider labels/folders; `mail_apply_label` changes local cached labels

### Attachments
- `mail_list_attachments` / `mail_get_attachment` / `mail_extract_attachments` / `mail_attachment_stats`

### Local-cache deletion staging
- `mail_stage_delete` / `mail_list_staged` / `mail_unstage` / `mail_commit_deletions` / `mail_deletion_log` / `mail_find_duplicates`

`mail_commit_deletions` removes local database rows only. It does not delete
messages from Gmail or Outlook.

### Local-cache rules, audit, and rollback
- `mail_list_rules` / `mail_create_rule` / `mail_delete_rule` / `mail_apply_rule`
- `mail_get_audit_log` / `mail_rollback`

### Real-time Sync & Analytics
- `mail_watch_start` / `mail_watch_stop` / `mail_watch_status` (Gmail push; Outlook delta-poll)
- `mail_analytics_summary` / `mail_analytics_query` / `mail_export_parquet`

---

### Shared archive search

CLI, MCP, HTTP and Discord keyword search use the same Boolean filters and local
message IDs. JSON searches return versioned metadata pages with grant-bound
continuation cursors. See the [query and pagination guide](000-docs/282-DR-GUID-shared-archive-search.md)
for exact-address semantics, timezone handling, limits and migration examples.

CLI automation can save a query for one explicit account and credential, then
list, run, page or delete it without opening the TUI:

```sh
intentmail saved-search save invoices 'from:billing@example.com subject:invoice' --account 1
intentmail saved-search list --account 1
intentmail saved-search run invoices --account 1 --limit 25
intentmail saved-search run invoices --account 1 --cursor '<nextCursor>'
intentmail saved-search delete invoices --account 1
```

Saved queries remain in the local archive across CLI restarts and are not
visible to a different credential, even when it can read the same account.

## Architecture

```
┌──────────────────────────────────────────┐
│   Claude Code / AI Assistant             │
└────────────────┬─────────────────────────┘
                 │ MCP Protocol (stdio)
┌────────────────▼─────────────────────────┐
│   IntentMail MCP Server (Node.js)        │
│   ┌────────────────────────────────────┐ │
│   │ 45 MCP Tools                       │ │
│   │ (search, send, rules, rollback)    │ │
│   └──────────────┬─────────────────────┘ │
│                  │                        │
│   ┌──────────────▼─────────────────────┐ │
│   │ Rules Engine + Audit Log           │ │
│   │ (dry-run, plan, rollback)          │ │
│   └──────────────┬─────────────────────┘ │
│                  │                        │
│   ┌──────────────▼─────────────────────┐ │
│   │ SQLite Storage + FTS5 Search       │ │
│   │ (local database, full-text index)  │ │
│   └──────────────┬─────────────────────┘ │
└──────────────────┼───────────────────────┘
                   │
      ┌────────────┴────────────┐
      │                         │
┌─────▼──────┐         ┌───────▼────────┐
│  Gmail API │         │  Outlook Graph │
│  (History) │         │  (Delta sync)  │
└────────────┘         └────────────────┘
```

---

## Features

### Delta Sync
- Gmail: Resumable all-mail backfill and atomic History API checkpoints; see [Gmail sync semantics](000-docs/287-DR-GUID-durable-gmail-sync.md).
- Outlook: Resumable folder-scoped Graph delta sync, including nested and hidden folders; see [Graph sync semantics](000-docs/288-DR-GUID-durable-graph-sync.md).
- Only fetches changed emails, not entire mailbox
- Works alongside normal email usage (web, mobile apps)

### Rules-as-Code
```javascript
// Create a rule
mail_create_rule({
  name: "Archive Newsletters",
  conditions: [
    { field: "from", operator: "contains", value: "newsletter" }
  ],
  actions: [
    { type: "archive" }
  ]
})

// Test it first (dry-run)
mail_apply_rule({ ruleId: 1, dryRun: true })
// Shows: "Would archive 15 emails"

// Apply it
mail_apply_rule({ ruleId: 1, dryRun: false })

// Changed your mind?
mail_rollback({ ruleId: 1 })
// Restores all emails to previous state
```

### Audit Trail
All actions logged with before/after states:
```json
{
  "ruleId": 1,
  "emailId": 42,
  "stateBefore": { "labels": ["INBOX"], "flags": [] },
  "stateAfter": { "labels": ["ARCHIVED"], "flags": ["SEEN"] },
  "executedAt": "2025-12-24T10:00:00Z"
}
```

### Local Storage

Mail defaults to `$XDG_DATA_HOME/intentmail/intentmail.db`, or
`~/.local/share/intentmail/intentmail.db` when `XDG_DATA_HOME` is unset.
`INTENTMAIL_DB_PATH` can select another file in a dedicated private directory.
Blobs, indexes, attachment caches, deletion backups and exports follow that
database directory. The application rejects paths inside Git repositories
(including ignored paths, linked worktrees and bare repositories), symlinked
ancestors/files, hard-linked files and unsafe existing ownership or permissions.
It creates directories with mode `0700` and private files with mode `0600` and
keeps a restrictive process umask for native database sidecars. These checks
require POSIX ownership and permission semantics.

Existing public directories or files are rejected; the application does not
change permissions on an arbitrary existing directory. Choose a dedicated state
directory and have its owner review/fix its permissions before retrying. A custom
attachment export must also use a private directory outside repositories. Derived
indexes are private mail data too. Local filesystem permissions do not isolate
other processes running as the same Unix user; use a dedicated service identity
for that boundary.

OAuth tokens use AES-256-GCM with an explicit private file, SOPS/helper reference,
or the existing `~/.config/intentmail/master.key` file. Legacy `INTENTMAIL_MASTER_KEY`
environment configuration remains supported. Keys are resolved fresh and checked
against the database; rotation updates all account tokens atomically. Mail bodies, attachments and indexes are
**not encrypted at rest by this change**. Choose encrypted storage/backups when
required, and preserve the token key separately from the mail snapshot.

Legacy `./data/` stores are not moved or deleted automatically. Before moving an
existing installation, stop its writers, preserve a consistent database and all
associated attachments, back up the token key, and restore into the private
directory. Stored attachment paths must be migrated too. Check message counts,
file hashes and SQLite integrity before retiring the old copy. Keep a live archive
and its `-wal`/`-shm` sidecars on a local filesystem on one host. Do not use NFS,
SMB, or another network filesystem for a live SQLite archive: WAL depends on
same-host shared memory and filesystem locking semantics. Stop archive writers
before moving the database and its blobs together. Migration startup rejects
future schema versions and gaps in migration history. Migration and rollback
automation is tracked by `intent-mail-oui`.

Before applying pending schema migrations, IntentMail creates a private verified
SQLite snapshot under `migration-snapshots/` in the configured state directory.
Each snapshot has a JSON manifest with the source and target schema versions and
an SQLite integrity result. This rollback snapshot covers the database (including
SQLite FTS indexes); migrations do not rewrite original content-addressed blob
objects. Preserve the matching blob directory and token key when restoring. The
snapshot contains mail in plaintext and is local recovery material, not an
encrypted or offsite backup. Stop every IntentMail process before restoring it;
preserve the failed database and any WAL sidecars before replacing database files.
To roll back, read `databaseSnapshot` from the manifest, stop the service and all
CLI/collector processes, move the active database and any `-wal`/`-shm` files to
separate failed-state names, copy the snapshot to a temporary file beside the
configured database, verify private ownership/mode and SQLite integrity, then
atomically rename it into the configured database path. Keep the blob and
attachment directories unchanged. Restart the same application version that
created the snapshot and verify account, cursor, message and blob availability
before resuming collection. Do not pair a snapshot with sidecars from the failed
database. Retain snapshots until the upgrade is accepted; remove them only as an
explicit local retention decision.
SQLite's [online backup guidance](https://sqlite.org/backup.html) explains its
consistent snapshot model, and [WAL documentation](https://sqlite.org/wal.html)
explains why live archives must remain on one host and retain their sidecars.

**Independent backup coverage is not configured automatically.** A successful backup of a
different path does not protect this archive. The source set must explicitly
include the configured database, original/attachment blobs and relevant state,
using a consistent SQLite snapshot rather than copying a live database alone.
Unconfigured archives have no verified backup. For exclusion, exclude the entire
state directory explicitly and recognize that this removes recovery coverage.
Encrypted independent offsite coverage is tracked by `intent-mail-bob`; clean-host
restore and key recovery are tracked by `intent-mail-btq`. Until those are
configured and verified, no offsite protection or recovery guarantee is claimed.

---

## Development Workflow

### Run Tests
```bash
npm test                 # Run all tests
npm run typecheck        # TypeScript strict mode check
```

### Database Inspection
```bash
sqlite3 "${INTENTMAIL_DB_PATH:-${XDG_DATA_HOME:-$HOME/.local/share}/intentmail/intentmail.db}"
> .tables
> SELECT id, provider, email, is_active FROM accounts;
> SELECT COUNT(*) FROM emails;
```

### OAuth Testing
```bash
# Synthetic consent, callback, refresh-race and public-entrypoint checks
npx vitest run src/security/oauth-consent.test.ts src/security/oauth-entrypoints.test.ts

# Real onboarding uses the documented loopback/SSH browser flow
intentmail auth connect gmail --profile archive
```

### Task Tracking
```bash
bd list                  # List all tasks
bd show <id>             # Show task details
bd update <id> --status in_progress
```

---

## Deployment

### Docker (Recommended)

**Quick start:**
```bash
docker-compose up -d
```

**For distribution:**
See [Docker Guide](000-docs/003-OD-DEPL-docker-deployment.md) for:
- Multi-platform builds (AMD64, ARM64)
- Docker Hub publishing
- Custom client connections
- Security best practices

### Deployment

This is a **self-hosted, stdio MCP** — you run it yourself; there is no cloud
deploy pipeline.

- **Local:** `npm ci && npm run build`, then `intentmail serve` (or wire it into
  your Claude Code / Claude Desktop config — see "Use as a Claude Code plugin").
- **Docker:** see the [Docker Guide](000-docs/003-OD-DEPL-docker-deployment.md).
- **SSH-first IMAP service:** see the [systemd collector guide](000-docs/304-OD-DEPL-ssh-first-systemd-service.md) and unit in `deploy/systemd/`.

---

## Security

OAuth 2.0 only. No passwords stored.

**Security features:**
- OAuth tokens encrypted (OS keychain)
- Input validation with Zod schemas
- Audit log for all actions
- Rate limiting with exponential backoff
- TypeScript strict mode

**Requirements:**
- Don't commit `.env` files
- Don't share OAuth credentials
- Test rules with dry-run first

Report vulnerabilities: [Security Policy](000-docs/002-TQ-SECU-security-policy.md)

---

## Roadmap

**Current (Phase 3):**
- Gmail connector (done)
- Rules engine (done)
- Outlook connector (needs testing)
- Integration tests (in progress)

**Next (Phase 4):**
- Real-time sync (push notifications)
- Background sync daemon
- Multi-account support
- Rule scheduling

**Later (Phase 5):**
- Web UI
- Analytics
- IMAP connector

---

## FAQ

**Q: Does this replace Gmail/Outlook?**
No - IntentMail is a layer on top. You keep using Gmail/Outlook normally. IntentMail just gives AI access to automate things.

**Q: What happens if I use Gmail while IntentMail is running?**
Everything stays in sync. Gmail is the source of truth. Changes you make in Gmail web/mobile show up in IntentMail, and vice versa.

**Q: Can I undo actions?**
Yes! Every rule execution is logged with before/after states. Use `mail_rollback` to restore emails to their previous state.

**Q: Is my email data safe?**
Email is stored locally in SQLite (not in the cloud). OAuth tokens are encrypted. Code is open source for review.

**Q: Does this work with personal Gmail accounts?**
Yes - works with both personal Gmail and Google Workspace accounts.

---

## Contributing

We welcome contributions! See [Contributing Guide](000-docs/032-DR-GUID-contributing.md) for:
- Code style guidelines
- How to add new connectors
- PR review process
- Where planning docs live

---

## Project Structure

```
intent-mail/
├── src/
│   ├── index.ts              # MCP server entry point
│   ├── mcp/tools/            # 45 MCP tool implementations
│   ├── connectors/           # Gmail, Outlook, IMAP
│   ├── rules/                # Rules engine + parser
│   ├── storage/              # SQLite + migrations
│   └── types/                # TypeScript interfaces
├── .github/workflows/        # CI (lint/test/build), security, release
├── tests/                   # Synthetic provider and process fixtures
└── data/                     # SQLite database (gitignored)
```

---

## License

Apache-2.0 — see [LICENSE](./LICENSE).

---

## Links

- **Documentation**: [`000-docs/`](000-docs/)
- **GitHub**: https://github.com/jeremylongshore/intent-mail
- **Issues**: Use Beads task tracking (`bd list`)
- **Security**: [Security Policy](000-docs/002-TQ-SECU-security-policy.md)
- **FAQ**: [FAQ](000-docs/004-DR-FAQS-frequently-asked.md) - Common questions answered
- **Docker**: [Docker Guide](000-docs/003-OD-DEPL-docker-deployment.md) - Deployment guide

---

**Stack**: TypeScript, Node.js 22.18+ (or 24.11+), SQLite, MCP SDK, Gmail API, Microsoft Graph

**Status**: Alpha. Breaking changes expected.
