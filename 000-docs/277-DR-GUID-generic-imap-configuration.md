# Generic IMAP configuration

**Existing:** `ImapEmailConnector` accepts a generic server and secret reference.
This establishes a connection and reads folders/messages. The [incremental
archive guide](278-DR-GUID-incremental-imap-archive.md) describes the separate
collection commands; a successful login alone does not mean the mailbox has been archived.

Set these non-secret values in the service environment:

```dotenv
IMAP_HOST=imap.example.com
IMAP_PORT=993
IMAP_TLS=implicit
IMAP_USER=mailbox@example.com
IMAP_PASSWORD_SOPS_FILE=/absolute/private/path/mail.sops.json
IMAP_PASSWORD_SOPS_KEY=IMAP_PASSWORD
```

`IMAP_TLS=implicit` defaults to port 993. `IMAP_TLS=starttls` defaults to port
143 and requires the server to upgrade before authentication. Cleartext and
untrusted certificates are rejected. See the [ImapFlow TLS options](https://imapflow.com/docs/api/imapflow-client/).
Programmatic configurations can provide a custom CA certificate without
disabling certificate verification.
The account setup commands classify rejected login, certificate trust failure
and unavailable host separately while returning only fixed redacted messages;
see the [setup workflow](278-DR-GUID-incremental-imap-archive.md).

The SOPS document must contain the selected top-level string key. JSON, YAML
and dotenv files are supported. The installed `sops` executable and its
decryption identity must be available to the runtime user. Decryption uses a
bounded subprocess with no shell; its output stays in memory, and error output
is not forwarded to callers or logs. See [SOPS extraction](https://getsops.io/docs/usage/advanced/).
Do not use the provider's administrative API key as a mailbox password.

An alternative is `IMAP_PASSWORD_ENV=MAILBOX_PASSWORD`, with that secret
injected into the named process environment variable, or a directly injected
`IMAP_PASSWORD`. Configure exactly one source. Do not copy a password into a
repository, sample file or command-line argument. Environment secrets remain
visible to processes with sufficient operating-system privileges; SOPS does
not eliminate the need for runtime ownership and credential lifecycle controls.

For a per-account connection, pass a validated `ImapConfig` to
`new ImapEmailConnector(config)`. Its `password` field is a reference such as
`{ kind: 'sops', path: '/private/mail.sops.json', key: 'IMAP_PASSWORD' }`, never
the password itself. Registration and persisted secret-reference management
are distinct from this connection interface.

## Provider selection and write limits

Normal `initEmailConnector()` and mailbox CLI commands now open the local
archive through an account-scoped credential. They do not select providers from
`IMAP_*`/Gmail environment variables and never fall back to mock mail. Register
and collect an account before opening the CLI; see the [account access and
migration guide](281-DR-GUID-account-access-credentials.md).

For explicitly constructed legacy `ImapEmailConnector` instances, generic
`IMAP_*` configuration takes precedence over the optional Gmail preset
(`GMAIL_USER_EMAIL` plus `GMAIL_APP_PASSWORD`). Both presets default to read-only
access. Read operations open mailboxes read-only. Every mutation checks the
connection's write capability before contacting the provider.

Generic IMAP connections do not initialize SMTP and do not support provider
writes, even if `readOnly` is set to false. Provider-specific draft/move/send
qualification remains in `intent-mail-n9a`, `intent-mail-o2v` and
`intent-mail-56e`. The legacy Gmail implementation can only enable its existing
write methods through an explicit programmatic Gmail configuration with
`readOnly: false`; this is not an approval or least-privilege authorization
system. Normal public entry points instead use the account-scoped controls described
in the access guide; direct provider construction remains trusted local code.

## Verification

`src/agents/imap-connection.test.ts` runs a real local IMAP protocol server
over trusted implicit TLS and STARTTLS. It checks folder listing, rejected
certificates, downgrade refusal before credentials, malicious authentication
responses, failed provider selection and connection cleanup.
`src/connectors/imap-config.test.ts` covers ambiguous settings, secret
references and suppressed subprocess errors. Connector tests verify read-only
mailbox selection and denial of every mutation.

A live MXroute verification uses only TLS login, folder listing and logout.
Its account-specific evidence and encrypted credential reference remain
outside Git. It does not fetch messages, append Sent copies, change flags,
start a collector or prove archive completeness.
