import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { explicitExternalUrl } from '../../security/untrusted-content.js';

export function MailPreview({ accountId, emailId, onClose }: { accountId: number; emailId: number; onClose: () => void }) {
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof api.preview>> | null>(null);
  const [error, setError] = useState(false);
  const [showHtml, setShowHtml] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false; setPreview(null); setError(false); setShowHtml(false); setLink(null);
    void api.preview(accountId, emailId).then(value => { if (!cancelled) setPreview(value); })
      .catch(() => { if (!cancelled) setError(true); });
    return () => { cancelled = true; };
  }, [accountId, emailId]);
  return <section aria-label="Message preview" className="im-wrap im-mail-preview">
    <button type="button" onClick={onClose}>Close preview</button>
    {error && <p role="alert">This message is unavailable.</p>}
    {!error && !preview && <p role="status">Loading message…</p>}
    {preview && <>
      <h2>{preview.subject || '(no subject)'}</h2>
      <p>{preview.from.name} {preview.from.address}</p>
      <p>Untrusted message content. External images are blocked. Links open only when you choose.</p>
      {preview.truncated && <p>This preview is shortened. The preserved original remains available.</p>}
      <button type="button" onClick={() => setShowHtml(value => !value)}>{showHtml ? 'Show plain text' : 'Show formatted preview'}</button>
      {showHtml ? <iframe title="Sanitized email preview" sandbox="" referrerPolicy="no-referrer" srcDoc={preview.document} />
        : <pre className="im-mail-text">{preview.text}</pre>}
      {preview.attachments.length > 0 && <section aria-label="Attachment information">
        <h3>Attachments</h3><p>Listed only; contents have not been opened or downloaded.</p>
        <ul>{preview.attachments.map(a => <li key={a.id}>{a.displayName} · {a.sizeBytes} bytes</li>)}</ul>
      </section>}
      {preview.externalLinks.length > 0 && <section aria-label="External addresses">
        <h3>External addresses</h3>
        <ul>{preview.externalLinks.map(url => <li key={url}><button type="button" onClick={() => setLink(explicitExternalUrl(url))}>Review {url}</button></li>)}</ul>
        {link && <div><p>This address is outside your mail archive:</p><pre>{link}</pre>
          <button type="button" onClick={() => { const url = explicitExternalUrl(link); if (url) window.open(url, '_blank', 'noopener,noreferrer'); setLink(null); }}>Open in new tab</button>
          <button type="button" onClick={() => setLink(null)}>Cancel</button>
        </div>}
      </section>}
    </>}
  </section>;
}
