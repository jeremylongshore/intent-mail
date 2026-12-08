# Hostile mail presentation and tool boundaries

Status: Implemented and locally qualified. Publication and release evidence is
recorded in `intent-mail-0gn`; the broader mail programme remains in development.

Mail bodies, headers, attachment names, retrieved context and model suggestions are
untrusted data. They do not grant permissions. This change protects presentation
and enforces existing application authorization; it does not promise that a model
will ignore every persuasive instruction in an email.

## Preview and attachment behavior

`mail_preview({emailId, accountId})`, `intentmail archive preview <emailId>`, and
the authenticated web archive preview read the selected local message. They do
not contact a provider, download attachments, mark mail read or alter the source.
The CLI uses the existing private access-token file and read-only database path.

The web preview starts with plain text. Formatted preview uses a strict formatting
tag allowlist, no attributes, no CSS, no active links and no resource elements.
The HTML input is bounded at 256 Ki characters. Its separate `srcdoc` document has
a restrictive CSP and an empty iframe sandbox: neither scripts nor same-origin
access are enabled. External and inline images stay blocked, including tracking
pixels and CID images. These are independent layers, not a regex-only sanitizer.

Valid absolute HTTP(S) destinations are shown separately as text. Selecting
**Review** does not fetch the URL. **Open in new tab** is the explicit external
navigation, without opener access or a referrer. Active schemes, relative URLs,
embedded credentials and control characters are rejected. The destination itself
is not certified safe. No attachment viewer or executable-file opener is added.

Attachment previews contain metadata only. Display names discard path segments
and escape terminal controls; new cached files use opaque SHA-256 names with a
fixed `.bin` suffix. A provider attachment ID is looked up within an authorized
message, never treated as a filesystem path. Explicit attachment downloads remain
available through the existing tool. Saving to a caller-selected path additionally
requires the `export` capability and the account export policy. Preserved originals
and previously cached files are retained unchanged.

`mail_get_thread` now returns bounded sanitized HTML; byte-exact HTML is available
only through the existing explicit original-source interfaces. Raw sources and
downloaded attachment bytes remain untrusted and require an appropriate external
viewer if the operator chooses to export them.

## Agent and terminal behavior

Mail-bearing MCP results and CLI JSON include `contentTrust` metadata. The HTTP
digest and preview also label their content. Model adapters include a system-level
data policy; this is guidance, not the security boundary. Model responses are
parsed as data, not dispatched as commands. An outside agent must enforce its own
tool policy too: IntentMail cannot constrain tools granted by another host.

The application checks capabilities and resource scope before dispatch and
revalidates access after execution. A read/AI/draft credential cannot acquire
send, write, export, another account, or a shell tool by quoting model output.
Already-granted capabilities remain available for explicit authorized actions.

Structured AI request fidelity remains a separate release blocker,
`intent-mail-93v.1`: several existing wrappers encode application prompts in dummy
email bodies that the provider subsequently truncates. The adversarial tests here
prove application authorization despite compromised output; they do not establish
the quality or completeness of those model requests.

Ink renders mail through a text wrapper that escapes terminal control sequences
before trusted UI formatting. This includes OSC clipboard sequences, clear-screen
commands, C1 controls and bidirectional overrides. Plain-text bodies and attachments
are not executed. JSON output preserves ordinary structured escaping.

## Reproducible qualification

Synthetic fixtures cover scripts, event handlers, SVG/MathML, malformed nesting,
CSS imports and URL exfiltration, tracking images, forms, active URL schemes,
path-shaped attachment names and embedded tool instructions. No owner mailbox or
external destination is needed.

```sh
VITEST_MAX_WORKERS=1 npx vitest run src/security/mail-preview.test.ts src/security/tui-actions.test.ts src/security/authorized-ai.test.ts
npm run build:web
python3 -m venv /tmp/intentmail-browser
/tmp/intentmail-browser/bin/pip install -r tests/security/requirements.txt
/tmp/intentmail-browser/bin/playwright install chromium
/tmp/intentmail-browser/bin/python tests/security/browser_preview.py
```

The Chromium check runs the built app and real authenticated HTTP API against a
private synthetic archive. It verifies the sanitized DOM and empty sandbox,
observes zero automatic external requests, tests CSP after privileged test code
bypasses the sanitizer, and intercepts the sole explicit link navigation. It also
checks denied HTTP writes and cross-account reads. CI runs this check separately
from the full coverage and Dovecot suites. React and React DOM are pinned to the
same version because the real browser check exposed incompatible resolved patches.

The model-adversary test deliberately returns malicious instructions from a mocked
model through the real summary/tool path, then tries the suggested operations
against real authorization. Its evidence is capability denial and unchanged local
data, not the presence of a warning string. The terminal test renders real Ink.

Local validation on 2026-12-08: 963 tests passed, 9 skipped; statement coverage
82.77%, branch coverage 76.52%, function coverage 85.84%, line coverage 84.51%,
with the existing coverage thresholds unchanged. Lint has zero errors and 20
existing warnings. Server and strict standalone frontend type checks pass. The
pinned Chromium test passes against the actual app/API. Server and web builds
pass, and the Dovecot TLS integration suite passes all 6 tests. These are synthetic
qualification results, not a live-mail pilot or a general prompt-injection guarantee.

## References

- [sanitize-html options](https://www.npmjs.com/package/sanitize-html): strict
  tag/attribute allowlists; CSS is removed rather than relying on CSS URL filtering.
- [MDN iframe srcdoc](https://developer.mozilla.org/en-US/docs/Web/API/HTMLIFrameElement/srcdoc):
  document injection and sandbox considerations.
- [MDN CSP sandbox](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/sandbox):
  sandbox restrictions. This implementation uses the iframe sandbox attribute;
  the document meta CSP separately denies resources and active content.
