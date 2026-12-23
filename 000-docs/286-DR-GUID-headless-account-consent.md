# Read-only account consent from an SSH session

Date: 2026-12-08. Implementation: `intent-mail-re1`.

Existing in source: Gmail/Graph consent profiles, five-minute single-use loopback
sessions, encrypted server-side PKCE, and account-wide token refresh coordination.
Live account onboarding and provider-wide sync qualification remain separate Beads.
No mailbox is connected or approved by this migration.

## Consent and application permissions

| Profile | Gmail provider scope | Microsoft Graph delegated scopes |
| --- | --- | --- |
| `archive` (default) | `gmail.readonly` | `Mail.Read`, `User.Read`, `offline_access` |
| `write` | `gmail.modify` | `Mail.ReadWrite`, `User.Read`, `offline_access` |
| `send` | `gmail.readonly`, `gmail.send` | `Mail.Read`, `Mail.Send`, `User.Read`, `offline_access` |
| `full` | `gmail.modify` | `Mail.ReadWrite`, `Mail.Send`, `User.Read`, `offline_access` |

Gmail names above use the `https://www.googleapis.com/auth/` prefix. Google’s
`gmail.modify` scope includes sending, so the `write` profile cannot promise
provider-level send isolation. IntentMail additionally denies send operations
unless the stored profile is `send` or `full` and the application credential has
`send`. Use `archive` for a provider-enforced read-only archive. Local drafts do
not need a provider write scope. [Google scope definitions](https://developers.google.com/workspace/gmail/api/auth/scopes).

Returned scopes must match the selected profile; broader mail grants and missing
scope evidence fail closed. Identity scopes are permitted. Graph requests offline
access for refresh tokens. This uses authorization-code PKCE, not a device-code
flow. [Microsoft authorization-code flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow).

Provider consent does not grant application capabilities or approve ingestion,
exports, AI calls, or external clients. Those decisions remain independent.

## Browser on the laptop, archive on the server

Configure provider client credentials and the archive key in the **server process
environment** using private secret sources. The CLI does not automatically load
`.env`; a private Node `--env-file` or the service environment can supply it. Never
paste client secrets, keys, refresh tokens, or authorization codes into commands.

Register the exact callback `http://127.0.0.1:3000/oauth/callback` with the provider
application. For another port, update both the registration and `--port`. The
session constructs this numeric-loopback URI and ignores legacy redirect-URI
environment overrides. Do not expose the callback on a public interface.

On the laptop, open an SSH session with a local forward (replace `dev-server`
with your SSH alias):

```bash
ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:3000:127.0.0.1:3000 dev-server
```

In that server shell, provision a registration-only application credential once:

```bash
intentmail access issue --label onboarding --accounts '' \
  --capabilities manage-accounts --days 1 \
  --file "$HOME/.intentmail/credentials/onboarding.token"
export INTENTMAIL_ACCESS_TOKEN_FILE="$HOME/.intentmail/credentials/onboarding.token"
intentmail auth connect gmail --profile archive --port 3000
```

Use `outlook` for Microsoft accounts. The command prints a JSON `authUrl` and
waits. Open that URL in the **laptop browser**, choose the intended account, and
consent. The browser’s loopback callback travels through SSH to the waiting
server. No browser is launched on the server. Keep the terminal and tunnel open.
The final JSON reports `status: complete` and the local `accountId`; interruption,
expiry, or denial requires a new session. No code or PKCE verifier is returned.

An MCP client can instead call `mail_auth_start` with `provider`, optional
`profile`, `port`, `accountId`, and `displayName`. It returns immediately. Open
`authUrl` using the same forward, then poll `mail_auth_complete` with **only**
`sessionId`. The MCP server must stay running. Legacy manual code/verifier inputs
are rejected. The session is bound to the credential that started it.

## Explicit approval before ingestion

New and upgraded accounts default to no ingestion or exports. As the local owner,
create a private policy file outside Git. For a managed mailbox, record an actual
authorization reference from its owner/administrator; the field records the
operator’s assertion and does not establish an employer’s permission by itself.
Example after that approval exists:

```json
{
  "archive": {
    "ownership": "managed",
    "allowed": true,
    "approvalReference": "private approval record reference"
  },
  "exportsAllowed": false,
  "cloudProviders": [],
  "externalClients": [],
  "localModel": null
}
```

Use `ownership: personal` for your own mailbox, with an owner approval reference.
Apply the complete policy and create a separate account credential:

```bash
intentmail policy set 1 --file /private/intentmail/account-1-policy.json
intentmail access issue --label collector --accounts 1 \
  --capabilities read,sync --file "$HOME/.intentmail/credentials/collector.token"
```

Replace `1` with the returned ID. Policy files replace the entire policy: omitted
fields revert to deny defaults. Add `mcp`, `http`, or `discord` only when approving
that client’s handling of the account. Exports need both `exportsAllowed: true`
and application `export`. Model calls need the explicit model destination and
application `ai`. See [disclosure policy](285-DR-GUID-account-disclosure-policy.md).
IMAP uses the same ingestion/export policy but does not need OAuth consent.

## Upgrades, renewal, and failure recovery

Schema 13 preserves existing accounts, tokens, and archived mail. Existing OAuth
tokens without consent evidence are **unverified**: provider operations require
fresh consent; they are never silently assigned broad permissions. Local archive
reads remain available under their existing application/client rules. Existing
collectors need explicit ingestion approval before restarting.

```bash
intentmail auth status 1
intentmail auth connect gmail --account 1 --profile archive --port 3000
```

Renewal requires a `manage-accounts` credential that explicitly includes account
`1`, plus the same provider and authenticated email identity. The registration
credential with an empty account list cannot renew existing accounts. Successful
renewal replaces consent and tokens atomically. Choosing a broader profile is an
explicit new browser flow; refresh never upgrades it. If a provider returns old,
broader consent, remove that application’s old authorization at the provider and
start a new archive-only consent flow. Do not merely relabel its local evidence.

`auth status` and `mail_list_accounts` report `unverified`, `refresh_due`, `active`,
`reauthorize`, or `revoked`. `active` reflects stored evidence and local expiry;
it is not a live provider probe. Provider `invalid_grant` or consent-required
responses mark renewal required. Temporary failures retain the account and return
a bounded error. An occupied callback port requires closing the prior flow or
using another provider-registered port. Expired sessions cannot be resumed.

## Implementation and validation boundaries

Only state hashes and encrypted PKCE verifiers persist; authorization codes never
persist. A callback is consumed before token exchange, validates exact loopback
Host/path and single state/code parameters, and returns fixed plain text without
provider error descriptions. Sessions are credential-bound, expire after five
minutes, and are invalidated by archive-key rotation. Process restart closes its
listeners; start a new flow. Old pending records expire automatically.

Refresh reads token bytes, consent, and token revision from one consistent SQLite
snapshot. It then uses a 45-second SQLite lease per account, a 20-second provider timeout,
a 30-second waiter budget, and token/consent revision checks before persistence.
Expired leases recover after a crashed worker. Refresh-token rotation is persisted
atomically. Google SDK implicit refresh and Graph 401 retry use this coordinator;
no mail-provider request holds a SQLite transaction open. Revocation during a request
prevents its result from being stored or returned; prior effects cannot be undone.

Synthetic tests cover scope separation, expiry, callback Host/state/replay,
credential revocation, encrypted storage, real loopback CLI operation, separate
Node-process refresh races (including a forced peer commit between token and
revision reads), SDK refresh/401 retries, stale token writes, and
managed-account ingestion/export denial. IMAP tests check stopping before IDLE
when ingestion approval is revoked. Provider-wide sync conformance, live account
qualification, and continuous operation remain their own release gates.

Public sync, send, attachment listing/download, and watch start/stop all use the
same provider-client factory. They never construct a separate OAuth client or
persist refreshes directly. `src/security/oauth-entrypoints.test.ts` exercises
these real handlers concurrently against synthetic provider transports, checks
one shared refresh per account, denies archive-profile sends before refresh,
and tests unverified consent and grant revocation. Cached attachment reads remain
local archive reads and do not require a provider token refresh.

## Moving a mailbox between providers

Starting at schema 36, the same address can identify an IMAP archive and a separate Gmail API or Microsoft Graph account. When the address moves, start a new archive consent session for the destination backend. Use the returned account ID for its ingestion policy, read grant and collector. The historical account retains its original numeric ID, messages, grants and cursor. Renewing an existing account by ID requires that its provider and backend match the consent flow.

An address lookup that matches several backends requires a backend or numeric account ID. Gmail push notifications select the Gmail API account, and IMAP registration selects the IMAP account. Each backend can register the same address once.
