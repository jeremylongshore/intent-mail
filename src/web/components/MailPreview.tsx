import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client.js';
import { explicitExternalUrl } from '../../security/untrusted-content.js';

interface DraftPreview {
  success: boolean;
  draft?: { body: string; suggestedSubject?: string; confidence: number; suggestions: string[] };
}

export function MailPreview({ accountId, emailId, canDraft = false, onClose }: { accountId: number; emailId: number; canDraft?: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof api.preview>> | null>(null);
  const [error, setError] = useState(false);
  const [showHtml, setShowHtml] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const [draft, setDraft] = useState<DraftPreview['draft'] | null>(null);
  const [draftLoading, setDraftLoading] = useState(false);
  const [draftError, setDraftError] = useState('');
  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    return () => { if (element?.open) element.close(); };
  }, []);
  useEffect(() => {
    let cancelled = false; setPreview(null); setError(false); setShowHtml(false); setLink(null); setDraft(null); setDraftError('');
    void api.preview(accountId, emailId).then(value => { if (!cancelled) setPreview(value); })
      .catch(() => { if (!cancelled) setError(true); });
    return () => { cancelled = true; };
  }, [accountId, emailId]);
  async function generateReplyPreview() {
    setDraftLoading(true); setDraftError(''); setDraft(null);
    try {
      const value = await api.draft<DraftPreview>({ mode: 'generate', intent: 'reply', replyToEmailId: emailId, accountId, tone: 'professional', length: 'short' });
      if (!value.success || !value.draft) throw new Error('Draft preview is unavailable.');
      setDraft(value.draft);
    } catch { setDraftError('Could not prepare a reply preview. Check AI access and try again.'); }
    finally { setDraftLoading(false); }
  }
  return <dialog ref={dialog} aria-labelledby={`preview-title-${emailId}`} className="im-mail-dialog"
    onCancel={event => { event.preventDefault(); close.current(); }}>
    <section aria-label="Message preview" className="im-mail-preview">
    <div className="im-preview-topbar">
      <p className="im-trust-strip">Local archive · External images blocked · Message content is untrusted</p>
      <button className="im-secondary" type="button" autoFocus onClick={() => close.current()}>Close preview</button>
    </div>
    <h2 id={`preview-title-${emailId}`}>{preview ? preview.subject || '(no subject)' : error ? 'Message unavailable' : 'Loading message'}</h2>
    {error && <p role="alert">This message is unavailable.</p>}
    {!error && !preview && <p role="status" aria-live="polite">Loading message…</p>}
    {preview && <>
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
      {canDraft && <section className="im-draft-preview" aria-label="Reply draft preview">
        <h3>Reply draft</h3>
        {!draft && <button className="im-secondary" type="button" disabled={draftLoading} onClick={() => { void generateReplyPreview(); }}>
          {draftLoading ? 'Preparing reply…' : 'Draft a reply with AI'}
        </button>}
        {draftError && <p role="alert">{draftError}</p>}
        {draft && <>
          <p>This draft is for review only. It has not been saved or sent.</p>
          {draft.suggestedSubject && <p><strong>Subject:</strong> {draft.suggestedSubject}</p>}
          <pre className="im-draft-body">{draft.body}</pre>
        </>}
      </section>}
    </>}
    </section>
  </dialog>;
}
