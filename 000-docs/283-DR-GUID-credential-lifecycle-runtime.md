# Credential lifecycle and unattended runtime

Status: Existing implementation in schema 11; production installation of the
service unit is a separate operations step. Bead: `intent-mail-6b8`.

## Explicit key provisioning

New OAuth archives need an explicitly provisioned key. Missing keys never
regenerate automatically. The historical default path is still read, so an
existing private `~/.config/intentmail/master.key` continues to work.

```bash
intentmail keys create --file /private/intentmail/master.key
export INTENTMAIL_MASTER_KEY_FILE=/private/intentmail/master.key
```

The command creates a random 256-bit key in a new private file and prints only
`{"created":true}`. It refuses existing files. Files and every path component
must be outside Git and free of symlinks; the file must have one link and belong
to the executing UID. Key/reference reads accept 0600 or read-only 0400 files.
Archive directories/files retain the existing 0700/0600 policy. Shared writable
ancestors are rejected, except sticky roots such as `/tmp` with private children.

Configure exactly one of `INTENTMAIL_MASTER_KEY_FILE`,
`INTENTMAIL_MASTER_KEY_REFERENCE_FILE` or legacy `INTENTMAIL_MASTER_KEY`.
Ambiguous/empty sources fail. The legacy environment value retains its historical
hex/base64/passphrase derivation for compatibility. New file/helper/SOPS keys
must be 32 bytes encoded as hex or padded base64; new provisioning uses hex.

A private reference file contains one of these shapes:

```json
{"kind":"file","path":"/private/intentmail/master.key"}
{"kind":"command","path":"/private/intentmail/read-key"}
{"kind":"sops","path":"/private/intentmail/secrets.sops.json","key":"MASTER_KEY"}
{"kind":"env","name":"LEGACY_ARCHIVE_KEY"}
```

These are alternatives, not one concatenated JSON document. IMAP password
references support the same four shapes in the private account profile. The
profile contains references, never an inline password. Existing environment
and SOPS IMAP configuration remains supported.

Helpers are trusted, owned executables outside Git, mode 0700 or 0500. They take
no arguments and run without a shell. stdout supplies exactly one nonempty
secret line, at most 16 KiB; stderr and subprocess exceptions are never exposed.
There is a 15-second deadline, SIGKILL on expiry, and a 64 KiB child-output cap.
Helpers must not launch detached descendants: they are trusted secret providers,
not a sandbox for arbitrary programs. Synchronous key resolution can block for
that deadline; prefer file/systemd credentials for normal unattended operation.

Child environments retain PATH and explicitly selected HOME, SOPS age key-file,
Google credential-file and AWS profile/region settings. They omit unrelated
mailbox/API secrets and Node injection flags. `SOPS_AGE_KEY_FILE` and
`GOOGLE_APPLICATION_CREDENTIALS` files receive the same private ownership/link
checks. Inline `SOPS_AGE_KEY` is not forwarded; use a private key file or the
standard SOPS key location under the configured HOME. The actual SOPS/age
qualification test creates disposable keys and encrypted data without cloud or
mailbox access. [Node's subprocess contract](https://nodejs.org/api/child_process.html#child_processexecfilefile-args-options-callback)
defines the shell-free execution and output/deadline controls used here.

## Rotation and recovery

Schema 11 stores an authenticated key-check ciphertext. Before adopting an
older archive, the configured key must decrypt every existing OAuth ciphertext.
No key bytes or plaintext provider token are stored in that binding. Reads
resolve their source afresh. Token writes and rotation hold SQLite write
transactions, preventing a process from inserting old-key ciphertext across a
completed rotation. Provider dispatch guards also recheck a bound archive key.

1. Stop collector/API writers. Preserve a consistent database backup and escrow
   the old key separately. Keep the old key for backups encrypted under it.
2. Create a different key with `keys create`. Prepare a private JSON reference
   to the replacement key. Keep the runtime configured with the old key.
3. Run `intentmail keys rotate --next-reference /private/intentmail/next.json`.
   The command updates all OAuth access/refresh tokens and the key binding in
   one immediate SQLite transaction. Account IDs, mail, grants, profiles and
   sync state are retained. A failed update rolls everything back.
4. Point the runtime to the replacement key and restart it. Rotation deliberately
   does not rewrite environment files, systemd units or secret-manager policy.
   Between commit and that configuration change, old-key readers/writers fail
   closed. The JSON receipt reports account count and `restartRequired: true`.

After an interrupted operator session, use the matching key for the database
generation that actually committed. A wrong key fails authentication without
modifying ciphertext. Restoring an older database requires its older escrowed
key. Losing every copy of the matching key makes the encrypted tokens
unrecoverable; reauthorize the provider rather than generating a replacement
under the old filename. Back up IMAP/SOPS references and their independent age
or KMS recovery material as well. A database backup alone is insufficient.

Deleting/revoking a configured source is noticed on its next resolution. It
does not cancel a request already dispatched or an authenticated IMAP session
mid-command. IMAP reconnect resolves the password again; missing local secrets
stop the collector instead of selecting another credential. Provider-side
password/token revocation remains the provider's responsibility.

## Dedicated systemd service

The repository supplies `deploy/systemd/intentmail.conf` for a dedicated
`intentmail` system user and `intentmail-imap@.service` for one account instance.
The unit passed `systemd-analyze verify`. It uses a non-login, non-root identity,
0700 state directory, 0077 umask, read-only application filesystem, hidden home
directories, no extra capabilities, no core dumps, and private credential copies.
It allows Internet sockets because IMAP requires them. This is not proof of a
completed production deployment or an offsite backup; those remain in the
operations/restore workstream.

For a fresh deployment, install the built application and production dependencies
read-only at `/opt/intentmail`, install the sysusers file, and create the service
identity with `systemd-sysusers`. Provision private `/etc/intentmail/credentials`
and `/var/lib/intentmail` for that identity. Register the private account profile
as that user, then issue a `read,sync` grant with the existing `access issue`
command. Keep the account number consistent with the unit instance.

The template loads `account-<id>.token`, `account-<id>.password` and `master.key`
from `/etc/intentmail/credentials`. Its configured bearer/key paths use `%d`.
For account 1, the IMAP profile's file reference is
`/run/credentials/intentmail-imap@1.service/imap-password`. No secret bytes belong
in `Environment=`, `ExecStart=`, profile JSON or command arguments.

`ExecStartPre` runs `intentmail runtime-check <id>`: it rejects root, validates
private state, verifies the grant's account/read/sync permissions, checks any
bound OAuth key, and resolves the IMAP secret. It does not log into the mailbox.
The collector then uses `imap sync <id> --watch`. `runtime-check` and `diagnostics`
are owner CLI operations, absent from MCP/HTTP discovery.

systemd copies credentials when starting a unit. Replacing/removing the source
file does not change an already running unit's private copy; restart the unit
to load new material. Database grant revocation still takes effect at the next
authorization check. This behavior follows
[systemd's credential mechanism](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#LoadCredential=ID[:PATH]).
Existing user-owned archives are not automatically moved/chowned by this change.
The migration/restore runbook must reconcile database, blobs, grants and keys
before switching a real account to the service identity.

## Diagnostics and threat boundary

`intentmail diagnostics` prints versioned counts, schema/Node versions, UID and
key-source type. It omits secrets, identities, environment dumps, paths and mail.
Normal startup stderr can include storage paths; the JSON stdout is the support
receipt. Exceptions sent to logs, tool results, UI errors and persisted failure
receipts use fixed allowlisted diagnostics. Arbitrary provider messages,
response bodies, headers and nested causes are not copied into those reports.
Historical logs are not rewritten by this change.

AES-GCM protects stored OAuth token columns against a database-only disclosure.
It does not encrypt mail, attachments, indexes or the whole database. Keys and
provider credentials exist in process memory during authorized use. Root or a
process running as the service UID can access that boundary; use encrypted
volumes/backups and a separately controlled key escrow where required.

Evidence: `key-rotation.test.ts` covers loss, permissions, wrong keys, rollback,
stale writers, account preservation and separate-key restore. Secret-source tests
cover argv/environment isolation, stderr, output caps, deadlines, links,
revocation and installed SOPS/age. `runtime-check.test.ts` uses real headless CLI
processes and read-only credential files. Diagnostic, transport, storage and
provider-policy tests cover public error/credential boundaries with synthetic data.
