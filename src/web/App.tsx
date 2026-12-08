import React, { useEffect, useRef, useState } from 'react';
import { DailyReview } from './components/daily-review/DailyReview.js';
import { api, setAccessToken } from './api/client.js';
import { MailPreview } from './components/MailPreview.js';

function ArchiveList({ accountId }: { accountId: number }) {
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [searchVersion, setSearchVersion] = useState(0);
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.messages>> | null>(null);
  const [error, setError] = useState('');
  const [loadingMore, setLoadingMore] = useState(false);
  const generation = useRef(0);
  useEffect(() => {
    generation.current++;
    let cancelled = false;
    setResult(null); setError(''); setLoadingMore(false);
    void api.messages(accountId, search).then(value => { if (!cancelled) setResult(value); })
      .catch((cause: unknown) => { if (!cancelled) setError(cause instanceof Error ? cause.message : 'Unable to read this account. Try again.'); });
    return () => { cancelled = true; generation.current++; };
  }, [accountId, search, searchVersion]);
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
    <form onSubmit={event => { event.preventDefault(); setSearch(query); setSearchVersion(version => version + 1); }}>
      <label>Search mail <input value={query} onChange={event => setQuery(event.target.value)} /></label>
      <button type="submit">Search</button>
    </form>
    {error && <p role="alert">{error}</p>}
    {!result && !error && <p role="status">Loading mail…</p>}
    {result && <p>Showing {result.emails.length} of {result.total} messages.</p>}
    {result && <p>Results captured {new Date(result.snapshotAt).toLocaleString()}. Last sync: {result.freshness.lastSyncAt ? new Date(result.freshness.lastSyncAt).toLocaleString() : 'not recorded'}.</p>}
    {result?.emails.map(email => <article className="im-row" key={email.id}>
      <h2>{email.available ? email.subject || '(no subject)' : 'Removed from the archive'}</h2>
      <p>{email.from?.address} {email.date ? `· ${new Date(email.date).toLocaleString()}` : ''}</p>
      <p>{email.snippet}</p>
      {email.available && <button type="button" onClick={() => setSelectedId(email.id)}>Preview message</button>}
    </article>)}
    {result?.nextCursor && <button type="button" disabled={loadingMore} onClick={() => { void loadMore(); }}>{loadingMore ? 'Loading…' : 'Load more'}</button>}
    {selectedId !== null && <MailPreview key={`${accountId}:${selectedId}`} accountId={accountId} emailId={selectedId} onClose={() => setSelectedId(null)} />}
  </section>;
}

export function App() {
  const [credential, setCredential] = useState('');
  const [accounts, setAccounts] = useState<Awaited<ReturnType<typeof api.accounts>>['accounts']>([]);
  const [capabilities, setCapabilities] = useState<string[]>([]);
  const [accountId, setAccountId] = useState<number | undefined>();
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
      setCredential(''); setSignedIn(true);
    } catch { logout(); setError('Sign-in failed. Check your access credential and API connection.'); }
    finally { setBusy(false); }
  }
  return <div className="app">
    <header className="app-header"><h1>IntentMail</h1>{signedIn && <button onClick={logout}>Sign out</button>}</header>
    <main className="app-main">
      {!signedIn ? <form onSubmit={login} autoComplete="off">
        <h2>Open your mail archive</h2>
        <label>Access credential <input type="password" autoComplete="off" required value={credential} onChange={event => setCredential(event.target.value)} /></label>
        <p>Your credential stays in memory for this session.</p>
        <button type="submit" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
        {error && <p role="alert">{error}</p>}
      </form> : <>
        <label>Account <select value={accountId ?? ''} onChange={event => setAccountId(Number(event.target.value))}>
          {accounts.map(account => <option value={account.id} key={account.id}>{account.email}</option>)}
        </select></label>
        {!accounts.length && <p>This credential has no active accounts.</p>}
        {accountId !== undefined && (capabilities.includes('ai')
          ? <DailyReview key={accountId} accountId={accountId} canWrite={capabilities.includes('write')} />
          : <ArchiveList key={accountId} accountId={accountId} />)}
      </>}
    </main>
  </div>;
}
