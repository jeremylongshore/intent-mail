import React, { useEffect, useState } from 'react';
import { DailyReview } from './components/daily-review/DailyReview.js';
import { api, setAccessToken } from './api/client.js';

function ArchiveList({ accountId }: { accountId: number }) {
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.messages>> | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let cancelled = false;
    setResult(null); setError('');
    void api.messages(accountId, search).then(value => { if (!cancelled) setResult(value); })
      .catch(() => { if (!cancelled) setError('Unable to read this account. Check your credential or sign in again.'); });
    return () => { cancelled = true; };
  }, [accountId, search]);
  return <section className="im-wrap" aria-label="Mail archive">
    <form onSubmit={event => { event.preventDefault(); setSearch(query); }}>
      <label>Search mail <input value={query} onChange={event => setQuery(event.target.value)} /></label>
      <button type="submit">Search</button>
    </form>
    {error && <p role="alert">{error}</p>}
    {!result && !error && <p role="status">Loading mail…</p>}
    {result && <p>Showing {result.emails.length} of {result.total} messages.</p>}
    {result?.emails.map(email => <article className="im-row" key={email.id}>
      <h2>{email.subject || '(no subject)'}</h2>
      <p>{email.from.address} · {new Date(email.date).toLocaleString()}</p>
      <p>{email.snippet}</p>
    </article>)}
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
