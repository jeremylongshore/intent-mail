# Incremental read-only IMAP archive

**Existing:** the IMAP collector registers an account with secret references,
backfills a configured history window in selected folders, fetches newer UIDs
and reconciles existing source flags and presence. It stores parsed message text,
HTML, headers, flags and attachment metadata in the private SQLite archive.
Schema version 8 added profiles; version 15 adds durable folder cycles and
coverage. See [the current folder contract](289-DR-GUID-complete-imap-folders.md)
for qualification status and exact selection/recovery behavior.

**In development:** original MIME/attachment-byte preservation (`intent-mail-c0q`),
logical deduplication/thread grouping (`intent-mail-m2h`), and the supervised service,
backup and recovery workstreams. This collector does not yet establish those
capabilities or replace the provider's originals. It never deletes provider mail.

## Register and run

Create a private JSON profile outside every Git repository, with mode `0600`.
Use a `0700` parent directory. Start with a no-network preview, then verify
credentials/TLS and folder access before registering. These commands print only
secret references, never resolved passwords:

```json
{
  "connection": {
    "host": "imap.example.com",
    "port": 993,
    "tls": "implicit",
    "user": "mailbox@example.com",
    "readOnly": true,
    "password": {
      "kind": "sops",
      "path": "/private/config/mail.sops.json",
      "key": "IMAP_PASSWORD"
    }
  },
  "sync": {
    "backfillDays": 30,
    "folderSelection": { "include": ["INBOX", "Sent"], "exclude": [] },
    "aliases": ["explicit-alias@example.test"],
    "pageSize": 50,
    "uidWindow": 1000,
    "maxPages": 20,
    "maxMessageBytes": 16777216,
    "pollingInterval": 60000
  }
}
```

```bash
intentmail imap presets
intentmail imap setup /private/config/mail-profile.json  # no network, no database writes
intentmail imap verify /private/config/mail-profile.json # TLS login, LIST and bounded STATUS only
intentmail imap register /private/config/mail-profile.json
# Substitute the account ID returned by registration.
intentmail access issue --label collector --accounts 1 --capabilities read,sync \
  --file "$HOME/.intentmail/credentials/collector.token"
export INTENTMAIL_ACCESS_TOKEN_FILE="$HOME/.intentmail/credentials/collector.token"
intentmail imap sync 1
intentmail imap sync 1 --watch
intentmail accounts list
intentmail archive disconnect 1
```

`imap setup` reports the database, blob, index and export paths; the read and
sync capabilities granted by this setup; TLS policy; folder and backfill scope;
and the separate account-owner decision required for archive and export policy.
It does not resolve the secret, create the database, or make a network request.
`imap verify` authenticates over verified TLS, lists selectable folders and
requests only each selected folder's message count. The counts are all-time
upper bounds, not an exact count inside the configured backfill window. It does
not fetch message bodies or change provider state. Wrong credentials, invalid
certificate trust and an unavailable host return distinct fixed diagnostics;
provider error text and secrets are never printed. Registration runs the same
verification again, prints its folder/count receipt, and persists the
account/profile only after it succeeds.
The count preflight covers at most 256 selected folders per verification; use
an explicit narrower selection if a server exposes more than that.

The generic IMAP protocol does not expose verified aliases. `sync.aliases` is
explicit owner-supplied metadata; aliases do not create accounts or imply
forwarding rights. Do not infer separate accounts from `To`/`Cc` addresses or
forwarding destinations. Check the account owner's managed-mail permission
before enabling archive export; setup never assumes that permission. The local
`archive disconnect` command stops collection while retaining stored mail.

Use the account ID returned by registration. Re-registering the same account
updates its secret reference and operational limits; no plaintext password is
stored in the profile table. The account's email must match the IMAP username.
Source identity and history-window changes are refused once cursors exist, to
prevent accidentally applying one mailbox's cursor to another. An explicit
rescan/reconfiguration workflow is not yet available.

The archive follows `INTENTMAIL_DB_PATH`, or the documented XDG/home default.
If an existing ancestor is group/world writable, startup refuses the path.
Set an explicit database path under a dedicated private directory; do not
weaken the check or silently change a shared directory's permissions. The same
override must be present for registration, collection and local queries.

`sync` performs one bounded run and prints aggregate progress. `caughtUp: false`
means more work remains or a folder failed; inspect the coverage array. A failed
folder makes one-shot CLI collection exit nonzero. `--watch` continues healthy
partial work immediately and delays retries after failures. It uses IDLE on one
selected folder when available, with periodic scans of every selected folder.
Servers without IDLE use polling. SIGINT/SIGTERM stop collection and close storage.
CLI collection requires a private `read,sync` credential; watch mode stops on
grant revocation at the next work boundary. Restart watch after rotating its
credential file. See the [access guide](281-DR-GUID-account-access-credentials.md).
`startDaemon()` also starts collectors for active profiles present at startup;
restart it to include newly registered profiles. Await `stopDaemon()` before
closing the database. Estate-wide scheduling/backpressure remains tracked by
`intent-mail-32o`.

MCP `mail_sync` uses the same IMAP collector without OAuth token loading.
Its `maxMessages` limits a run; `caughtUp` distinguishes partial progress.
`forceInitial` is rejected for IMAP and leaves its cursors intact.

## Cursor and read-only guarantees

The initial window uses IMAP INTERNALDATE, starting at UTC midnight on the
cutoff date. The cutoff and initial UID ceiling persist with the cursor, so a
restart does not shift a partially completed backfill window. After backfill,
new UIDs are imported even when their internal dates are older than the window.

Every search has explicit lower and upper UIDs. The collector avoids the IMAP
`N:*` range trap that can return the last old message when N exceeds the current
highest UID. Folder pages use read-only `EXAMINE` and source fetches use
`BODY.PEEK`. See [ImapFlow mailbox access](https://imapflow.com/docs/guides/mailbox-management/)
and [message fetching](https://imapflow.com/docs/guides/fetching-messages/).

Each page commits its parsed messages, source membership and cursor revision
atomically. A failure leaves that page's previous cursor intact. A disappearing
message causes a retry; the next search reconciles the gap. A UIDVALIDITY change
starts a bounded rescan and marks prior-generation membership absent while
retaining archived rows. Different UID generations remain distinct source
records; cross-generation logical deduplication is separate work.

Message literals and accumulated page sources are bounded. An oversized,
truncated or unparseable message stops progress with an error rather than being
silently skipped. MIME parsing disables automatic HTML-to-text/link conversion;
stored HTML still requires the separate safe-rendering controls before display.
Attachment bytes are not yet retained by this collector. Existing-message flags
and expunges are reconciled through bounded metadata reads after the new-UID scan.

Account freshness is updated only after all selected folders complete their
observed cycle without failures. Slow backfill, provider failures or oversized messages
can exceed the polling interval; partial progress is never reported as complete.

## Evidence

The local TLS protocol fixture verifies bounded backfill, independent folder
and account identities, restart, UID resets, atomic failure/retry, expunge races,
MIME decoding, limits and absence of mailbox mutations. Collector tests measure
new-message ingestion within the configured interval for IDLE and polling,
then verify shutdown. CLI and MCP tests use the same SQLite archive and verify
registration, partial progress, forced-reset refusal and signal handling.

Live account evidence stays in a private receipt outside Git. A successful
bounded run proves only its reported folders/window/progress, not complete
coverage of every account or an independently recoverable backup.
