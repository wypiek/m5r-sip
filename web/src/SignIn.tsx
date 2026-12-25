import { useCallback, useEffect, useState } from 'react';
import type { Claim } from '../../server/src/protocol.ts';
import { api, ApiError } from './api.ts';
import { DomainField } from './FitDomain.tsx';
import { CopyRow, useDisplaySize } from './ui.tsx';
import { Logo } from './Logo.tsx';

const SAVED = 'm5r-claim';
const CHECK_EVERY = 10_000;

/** DNS can take a while, so a half-finished claim survives closing the tab. */
function savedClaim(): Claim | null {
  try {
    const claim = JSON.parse(localStorage.getItem(SAVED) ?? 'null') as Claim | null;
    return claim && claim.expiresAt > Date.now() ? claim : null;
  } catch {
    return null;
  }
}

export function SignIn({ onDone, calling }: { onDone(): void; calling: string }) {
  const [claim, setClaim] = useState(savedClaim);
  const [linking, setLinking] = useState(false);

  const keep = (next: Claim | null) => {
    if (next) localStorage.setItem(SAVED, JSON.stringify(next));
    else localStorage.removeItem(SAVED);
    setClaim(next);
  };
  const done = () => {
    keep(null);
    onDone();
  };

  return (
    <div className="page sign-in">
      <header className="bar"><Logo /></header>
      {claim ? (
        <Prove claim={claim} onDone={done} onBack={() => keep(null)} />
      ) : linking ? (
        <Link onDone={done} onBack={() => setLinking(false)} />
      ) : (
        <Choose onClaim={keep} onLink={() => setLinking(true)} calling={calling} />
      )}
    </div>
  );
}

function Choose({ onClaim, onLink, calling }: { onClaim(c: Claim): void; onLink(): void; calling: string }) {
  const [domain, setDomain] = useState('');
  const [invite, setInvite] = useState(() => new URLSearchParams(location.search).get('invite') ?? '');
  const [inviteOnly, setInviteOnly] = useState(false);
  useEffect(() => void api.info().then((i) => setInviteOnly(i.inviteOnly), () => {}), []);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const size = useDisplaySize();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!domain) return;
    setBusy(true);
    setError('');
    try {
      onClaim(await api.claim(domain, invite || undefined));
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <main className="hero">
      <form onSubmit={submit}>
        {calling && <p className="lead">To reach <b>{calling}</b>, sign in with a domain of your own.</p>}
        <h1 className="ask">Which domain should people call you on?</h1>
        <DomainField label="Your domain" value={domain} onChange={setDomain} max={size} autoFocus />
        {inviteOnly && (
          <label className="field">
            Invite code
            <input value={invite} onChange={(e) => setInvite(e.target.value.toUpperCase())} autoComplete="off" spellCheck={false} maxLength={20} />
            <small>This server is invite-only. If your domain is already on it, leave this empty.</small>
          </label>
        )}
        {error && <p className="problem" role="alert">{error}</p>}
        <div className="actions">
          <button className="button main" disabled={busy || !domain}>Use this domain</button>
          <button type="button" className="button" onClick={onLink}>I have a sign-in code</button>
        </div>
      </form>
      <p className="note">
        Any domain or subdomain you can add a DNS record to will work. It becomes your number for calls and messages.
        Your website and email on it are not affected.
      </p>
    </main>
  );
}

function Prove({ claim, onDone, onBack }: { claim: Claim; onDone(): void; onBack(): void }) {
  const [status, setStatus] = useState('Waiting for the record to show up.');
  const [checking, setChecking] = useState(false);
  const [expired, setExpired] = useState(false);
  const { id, secret } = claim;

  const check = useCallback(async () => {
    setChecking(true);
    try {
      const res = await api.checkClaim({ id, secret });
      if (res.status === 'verified') return onDone();
      const at = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
      setStatus(res.status === 'pending' ? `Not there yet, as of ${at}.` : `DNS did not answer at ${at}. Trying again shortly.`);
    } catch (err) {
      setStatus((err as Error).message);
      if (err instanceof ApiError && err.status === 404) setExpired(true);
    }
    setChecking(false);
  }, [id, secret]);

  useEffect(() => {
    if (expired) return;
    const timer = setInterval(() => {
      if (!document.hidden) void check();
    }, CHECK_EVERY);
    return () => clearInterval(timer);
  }, [check, expired]);

  const short = claim.domain.split('.').length === 2;
  return (
    <main className="hero">
      <h1 className="ask">Add this DNS record to show that {claim.domain} is yours</h1>
      <dl className="record">
        <CopyRow label="Type" value={claim.record.type} />
        <CopyRow label="Name" value={claim.record.name} />
        <CopyRow label="Value" value={claim.record.value} />
      </dl>
      <p className="note">
        Add it wherever you manage DNS for the domain.{' '}
        {short
          ? <>If your provider fills in <b>{claim.domain}</b> by itself, enter just <b>_m5r</b> as the name.</>
          : <>If your provider fills in the main domain by itself, leave that part off the name.</>}{' '}
        Leave the record in place afterwards: it is how M5R knows the domain is still yours.
      </p>
      {claim.taken && (
        <p className="warning">
          {claim.domain} is already on M5R. Verifying it here signs out its other devices and erases its contacts, chats and call history.
          If you are still signed in somewhere, get a sign-in code from Settings on that device instead.
        </p>
      )}
      <p className="status" role="status">{status}</p>
      <div className="actions">
        {!expired && <button className="button main" onClick={check} disabled={checking}>{checking ? 'Checking' : 'Check now'}</button>}
        <button className={expired ? 'button main' : 'button'} onClick={onBack}>{expired ? 'Start again' : 'Use another domain'}</button>
      </div>
    </main>
  );
}

function Link({ onDone, onBack }: { onDone(): void; onBack(): void }) {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      await api.link(code);
      onDone();
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <main className="hero">
      <form onSubmit={submit}>
        <h1 className="ask">Enter the code from your other device</h1>
        <input
          className="code-field" aria-label="Sign-in code" placeholder="XXXXX-XXXXX" value={code} autoFocus
          onChange={(e) => setCode(e.target.value.toUpperCase())} autoComplete="off" spellCheck={false} maxLength={16}
        />
        {error && <p className="problem" role="alert">{error}</p>}
        <div className="actions">
          <button className="button main" disabled={code.length < 10}>Sign in</button>
          <button type="button" className="button" onClick={onBack}>Back</button>
        </div>
      </form>
      <p className="note">On a device that is already signed in, open Settings and choose “Add a device”.</p>
    </main>
  );
}
