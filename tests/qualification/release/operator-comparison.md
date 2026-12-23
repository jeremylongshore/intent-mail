# Offline operator comparison

## Two accounts on one dev server

Run from a checkout with Node 22, `npm ci`, Docker access, Neverest 1.0.0 and Himalaya 3.0.0. The Linux x86-64 release tarballs used in the recorded run had these SHA-256 digests.

| Asset | SHA-256 |
|---|---|
| [Neverest](https://github.com/pimalaya/neverest/releases/tag/v1.0.0) | `4b0d4e9b9ddbcd57ede8482f94f4bba8d0c117459363a9c0e831fe8599440163` |
| [Himalaya](https://github.com/pimalaya/himalaya/releases/tag/v3.0.0) | `508514408465f03578b36d2c57e7ad5bbcfd023193931d7524a3a36664a2128b` |

```sh
docker pull dovecot/dovecot@sha256:6b9904b24238f93539a54e409a0b93afe19fe03775844102a17b45a79e2d4ff5
node --import tsx tests/qualification/release/compare-offline.mjs /path/to/neverest /path/to/himalaya
```

The script creates two synthetic IMAP accounts with matching subjects and Message-IDs but different bodies. It runs IntentMail's collector and a one-way, retained Neverest store against the same INBOXes. Both added one message per account, then only the new message for the first account, then zero on repeat. After the fixture server stopped, IntentMail's MCP search with separate single-account grants and Himalaya's account-selected pimdir search each returned two originals for the first account and one for the second. All recovered bytes matched. This exercises account selection, incremental sync and offline access on a single host. Timing, production enrollment and access by a hostile local user are outside the measured scope.

## Three-message portable restore

The mixed-provider fixture at commit `6492a007f6b74282c0f707528dcda8495502891a` contains three synthetic EML files and a manifest. IntentMail's independent-host restore test imported all three, skipped all three on repeat and verified the recovered originals against the manifest.

For Mail Archiver 2612.1, the recorded run used image `s1t5/mailarchiver@sha256:e68d6b3f347bfd7101c495e1109c13923e4157a6cca4222a9cdd566a5a97816c` with a disposable PostgreSQL 17 database. Enable `RawMessages__Enabled=true` before import to retain original bytes. Create an import-only fixture account, put the three EML files in a ZIP under `INBOX/`, and mount it at `/app/imports/mail.zip`. With the fixture account ID, run the following twice inside the application container.

```sh
dotnet MailArchiver.dll --import-eml --file /app/imports/mail.zip --account-id "$account_id"
```

The first run imported three messages. The second skipped three duplicates. After web login and the required bootstrap password change, downloading each message via `/Emails/Export/{id}?format=Eml` returned the original byte array and its matching `X-Raw-Message-Sha256` header. This result applies to original-message storage enabled before import. The upstream default disables it.
