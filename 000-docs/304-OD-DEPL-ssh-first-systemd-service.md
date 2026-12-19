# SSH-first systemd collector

`deploy/systemd/intentmail-imap@.service` is a per-account, read-only IMAP collector unit. It runs as the dedicated `intentmail` Unix identity, stores the database and content-addressed archive under `/var/lib/intentmail`, and binds no network listener. For remote interactive access, keep the API loopback-only and use an SSH tunnel.

## Install the service files

Build and install a reviewed IntentMail release under `/opt/intentmail` with `dist/cli/index.js`, production `node_modules`, and `package.json`. Then run the idempotent systemd setup script as root. It creates the dedicated account and private credential directory, installs the unit and reloads systemd; it does not start an account instance before its credentials and profile are ready.

```sh
sudo ./deploy/systemd/install.sh
```

Place each credential source file in `/etc/intentmail/credentials` with root ownership and mode `0400`. The service manager loads only the account token, master key and account password into that unit's private read-only credentials directory. Do not put credential values in unit environment assignments or command arguments. The running process can read only the credentials listed by its unit. systemd documents this access model in [systemd.exec: credentials](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#Credentials).

Create an IMAP profile whose password reference uses the loaded credential ID, for example `{"kind":"systemd","name":"imap-password"}`. The account's runtime token and archive master key are supplied as `access-token` and `master-key` credentials. Register the profile and provision the account grant as the `intentmail` OS user, with the configured `INTENTMAIL_DB_PATH`; profile, token, and key files must remain private. Run `runtime-check <accountId>` as a content-free credential and policy check before enabling `intentmail-imap@<accountId>.service`.

## Start and operate

```sh
systemctl enable --now intentmail-imap@<accountId>.service
systemctl status intentmail-imap@<accountId>.service
journalctl -u intentmail-imap@<accountId>.service
```

The unit checks for at least 1 GiB of free archive space before startup; set `INTENTMAIL_MIN_FREE_BYTES` in a reviewed unit override to choose another threshold. The unit allows two CPUs of aggregate execution time (CPUQuota=200%), caps memory at 1536 MiB and limits the service to 128 tasks. `KillMode=control-group` makes stop and restart signal remaining descendants in the unit cgroup. `TimeoutStopSec` bounds shutdown; the collector handles SIGTERM and persists cursor progress transactionally. systemd starts it after network-online and restarts failures with a bounded start rate.

Each account instance shares the one SQLite archive. SQLite serializes writers and IntentMail uses durable account leases to reject duplicate collector ownership; don't create a second copy of this unit with a different unit name pointing at the same archive. Keep SQLite and its WAL sidecars on a local filesystem on one host.

Uninstall by stopping and disabling configured account instances, removing the unit and sysusers files, then running `systemctl daemon-reload` and `systemd-sysusers`. Preserve `/var/lib/intentmail` and credential recovery material. Purge archive state only as a separate, explicitly reviewed operation after a verified backup and a clean-host restore test.

## Qualification

On a disposable Ubuntu 24.04 guest, the enabled collector archived a synthetic Dovecot message, survived a full guest restart with a different kernel boot ID, retained the first message’s local archive ID, and advanced the INBOX cursor to UID 2 when a second message arrived. [Guest reboot qualification](https://github.com/jeremylongshore/intent-mail/actions/runs/50436755338/job/155623123105)

The separate hosted lifecycle run exercised installation twice, continued collection after SSH logout, repeated SIGTERM and fatal process termination, detached-worker cleanup, isolated service credentials and archive retention after uninstall. Production mailbox onboarding and offsite backup require separate verification. [Service lifecycle qualification](https://github.com/jeremylongshore/intent-mail/actions/runs/50436755338/job/155623122726)

## Gmail and Microsoft Graph

For an enrolled OAuth account, install the release and units with the same dedicated service identity and archive directory described above. Complete read-only provider consent, archive approval and key provisioning first. Give each account its own read/sync grant. Under the root-only `/etc/intentmail/credentials` directory, provision the following files with mode `0600`. Replace `N` with the local account ID.

| File | Contents |
| --- | --- |
| `account-N.token` | IntentMail bearer token restricted to account N |
| `master.key` | Key for the service archive |
| `account-N.oauth.env` | `GMAIL_CLIENT_ID=…` or `OUTLOOK_CLIENT_ID=…`; optionally `OUTLOOK_TENANT_ID=…` for a tenant-specific registration |
| `account-N.client-secret` | Client secret for that account's provider application |

Run `systemctl enable --now intentmail-oauth@N.timer`. Inspect `systemctl list-timers 'intentmail-oauth@*'` and `journalctl -u intentmail-oauth@N.service`. Each activation runs `intentmail sync collect-oauth N` once, commits bounded progress and exits. The timer schedules another attempt five minutes after the service stops. A failed activation is visible in the journal. Existing provider retry deadlines and account leases remain in force. Stop and disable the timer before maintenance and stop any active service instance. The installer leaves all timers disabled until the operator enables an enrolled account.
