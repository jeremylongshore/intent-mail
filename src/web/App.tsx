import React, { useEffect, useRef, useState } from 'react';
import { DailyReview } from './components/daily-review/DailyReview.js';
import { api, setAccessToken } from './api/client.js';
import { MailPreview } from './components/MailPreview.js';

function ArchiveList({ accountId, canDraft }: { accountId: number; canDraft: boolean }) {
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const previewTriggers = useRef(new Map<number, HTMLButtonElement>());
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [folder, setFolder] = useState('');
  const [folders, setFolders] = useState<Array<{ id: string; name: string; role: string | null }>>([]);
  const [searchVersion, setSearchVersion] = useState(0);
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.messages>> | null>(null);
  const [error, setError] = useState('');
  const [loadingMore, setLoadingMore] = useState(false);
  const generation = useRef(0);
  useEffect(() => {
    let cancelled = false;
    setFolders([]); setFolder('');
    void api.folders(accountId).then(value => { if (!cancelled) setFolders(value.folders); })
      .catch(() => { if (!cancelled) setFolders([]); });
    return () => { cancelled = true; };
  }, [accountId]);
  useEffect(() => {
    generation.current++;
    let cancelled = false;
    setResult(null); setError(''); setLoadingMore(false);
    void api.messages(accountId, search, undefined, folder || undefined).then(value => { if (!cancelled) setResult(value); })
      .catch((cause: unknown) => { if (!cancelled) setError(cause instanceof Error ? cause.message : 'Unable to read this account. Try again.'); });
    return () => { cancelled = true; generation.current++; };
  }, [accountId, search, folder, searchVersion]);
  async function loadMore() {
    if (!result?.nextCursor || loadingMore) return;
    const cursor = result.nextCursor; const snapshot = result.snapshotId; const requestGeneration = generation.current;
    setLoadingMore(true); setError('');
    try {
      const page = await api.messages(accountId, '', cursor);
      if (requestGeneration === generation.current) setResult(current => current?.snapshotId === snapshot && current.nextCursor === cursor
        ? { ...page, emails: [...current.emails, ...page.emails] } : current);
    } catch { if (requestGeneration === generation.current) setError('These results expired or became unavailable. Run your search again.'); }
    finally { if (requestGeneration === generation.current) setLoadingMore(false); }
  }
  return <section className="im-wrap" aria-label="Mail archive">
    <form className="im-searchbar" onSubmit={event => { event.preventDefault(); setSearch(query.trim()); setSearchVersion(version => version + 1); }}>
      <div className="im-search-field">
        <label htmlFor="archive-search">Search mail</label>
        <input id="archive-search" name="query" type="search" value={query} onChange={event => setQuery(event.target.value)} />
      </div>
      <div className="im-folder-field">
        <label htmlFor="archive-folder">Folder</label>
        <select id="archive-folder" value={folder} onChange={event => setFolder(event.target.value)}>
          <option value="">All folders</option>
          {folders.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
        </select>
      </div>
      <button className="im-primary" type="submit">Search</button>
    </form>
    {error && <p className="im-alert" role="alert">{error}</p>}
    {!result && !error && <p role="status" aria-live="polite">Loading mail…</p>}
    {result && <p role="status" aria-live="polite">Showing {result.emails.length} of {result.total} messages.</p>}
    {result && <p className="im-freshness">Results captured {new Date(result.snapshotAt).toLocaleString()}. Last sync: {result.freshness.lastSyncAt ? new Date(result.freshness.lastSyncAt).toLocaleString() : 'not recorded'}.</p>}
    {result && <ol className="im-results" aria-label="Mail search results" aria-busy={!result}>
      {result.emails.map(email => <li key={email.id}>
        <article className="im-row" aria-label={`Message: ${email.available ? email.subject || 'no subject' : 'Removed from the archive'}`}>
          <h2>{email.available ? email.subject || '(no subject)' : 'Removed from the archive'}</h2>
          <p className="im-meta">{email.from?.address} {email.date ? `· ${new Date(email.date).toLocaleString()}` : ''}</p>
          <p>{email.snippet}</p>
          {email.available && <button ref={node => { if (node) previewTriggers.current.set(email.id, node); else previewTriggers.current.delete(email.id); }}
            className="im-secondary" type="button" onClick={() => setSelectedId(email.id)}>Preview message</button>}
        </article>
      </li>)}
    </ol>}
    {result?.nextCursor && <button className="im-secondary im-load-more" type="button" disabled={loadingMore} onClick={() => { void loadMore(); }}>{loadingMore ? 'Loading…' : 'Load more'}</button>}
    {loadingMore && <p role="status" aria-live="polite">Loading more messages…</p>}
    {selectedId !== null && <MailPreview key={`${accountId}:${selectedId}`} accountId={accountId} emailId={selectedId} canDraft={canDraft}
      onClose={() => { setSelectedId(null); requestAnimationFrame(() => previewTriggers.current.get(selectedId)?.focus()); }} />}
  </section>;
}

export function App() {
  const [credential, setCredential] = useState('');
  const [accounts, setAccounts] = useState<Awaited<ReturnType<typeof api.accounts>>['accounts']>([]);
  const [capabilities, setCapabilities] = useState<string[]>([]);
  const [accountId, setAccountId] = useState<number | undefined>();
  const [view, setView] = useState<'archive' | 'review'>('archive');
  const [signedIn, setSignedIn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const logout = () => {
    setAccessToken(''); setCredential(''); setAccounts([]); setCapabilities([]); setAccountId(undefined); setSignedIn(false);
  };
  async function login(event: React.FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    setAccessToken(credential.trim());
    try {
      const [health, data] = await Promise.all([api.health(), api.accounts()]);
      setAccounts(data.accounts); setAccountId(data.accounts[0]?.id); setCapabilities(health.capabilities);
      setView('archive');
      setCredential(''); setSignedIn(true);
    } catch { logout(); setError('Sign-in failed. Check your access credential and API connection.'); }
    finally { setBusy(false); }
  }
  return <div className="app">
    <header className="app-header"><h1>IntentMail</h1>{signedIn && <button type="button" className="im-secondary" onClick={logout}>Sign out</button>}</header>
    <main className="app-main">
      {!signedIn ? <form onSubmit={login} autoComplete="off">
        <h2>Open your mail archive</h2>
        <label>Access credential <input type="password" autoComplete="off" required value={credential} onChange={event => setCredential(event.target.value)} /></label>
        <p>Your credential stays in memory for this session.</p>
        <button type="submit" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
        {error && <p role="alert">{error}</p>}
      </form> : <>
        <div className="im-contextbar">
          <label htmlFor="account-select">Account</label>
          <select id="account-select" value={accountId ?? ''} onChange={event => { setAccountId(Number(event.target.value)); setView('archive'); }}>
            {accounts.map(account => <option value={account.id} key={account.id}>{account.email}</option>)}
          </select>
          <span className="im-local-note">Private local archive</span>
        </div>
        {capabilities.includes('ai') && <nav className="im-view-nav" aria-label="Mail views">
          <button type="button" aria-pressed={view === 'archive'} onClick={() => setView('archive')}>Archive</button>
          <button type="button" aria-pressed={view === 'review'} onClick={() => setView('review')}>Daily review</button>
        </nav>}
        {!accounts.length && <p role="status">This credential has no active accounts.</p>}
        {accountId !== undefined && (view === 'review' && capabilities.includes('ai')
          ? <DailyReview key={accountId} accountId={accountId} canWrite={capabilities.includes('write')} />
          : <ArchiveList key={accountId} accountId={accountId} canDraft={capabilities.includes('draft') && capabilities.includes('ai')} />)}
      </>}
    </main>
  </div>;
}
