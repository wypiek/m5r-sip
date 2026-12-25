import { useCallback, useEffect, useState } from 'react';
import type { AdminInfo } from '../../server/src/protocol.ts';
import { api } from './api.ts';
import { CopyRow, when, type Act } from './ui.tsx';

export function Admin({ act }: { act: Act }) {
  const [info, setInfo] = useState<AdminInfo | null>(null);
  const [note, setNote] = useState('');
  const [domain, setDomain] = useState('');
  const [filter, setFilter] = useState('');
  const [staff, setStaff] = useState('');
  const load = useCallback(() => api.admin().then(setInfo), []);
  useEffect(() => void act(load()), [act, load]);
  if (!info) return <main />;

  const change = (work: Promise<unknown>) => act(work.then(load));
  const ban = (d: string) => {
    if (!confirm(`Ban ${d} and everything under it? Their accounts, contacts and chats are erased. This can't be undone by unbanning.`)) return Promise.resolve(false);
    return change(api.ban(d));
  };
  const accounts = info.accounts.filter((a) => a.domain.includes(filter.toLowerCase()));

  return (
    <main className="admin">
      <h1>Admin</h1>
      <section>
        <h2>Joining</h2>
        <label className="choice">
          <input type="checkbox" checked={info.inviteOnly} onChange={(e) => change(api.setInviteOnly(e.target.checked))} />
          New domains need an invite
        </label>
        <form className="inline" onSubmit={async (e) => { e.preventDefault(); if (await change(api.createInvite(note))) setNote(''); }}>
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Who is it for? (optional)" aria-label="Who the invite is for" maxLength={80} />
          <button className="button small">Create invite</button>
        </form>
        {info.invites.map((i) => (
          <div key={i.code} className="invite">
            <p><b>{i.note || 'Invite'}</b> {i.usedBy ? `used by ${i.usedBy}` : 'not used yet'} <button className="text-button" onClick={() => change(api.deleteInvite(i.code))}>{i.usedBy ? 'Clear' : 'Withdraw'}</button></p>
            {!i.usedBy && <dl className="record"><CopyRow label="Link" value={`${location.origin}/?invite=${i.code}`} /></dl>}
          </div>
        ))}
      </section>

      {info.support && (
        <section>
          <h2>Support</h2>
          <p className="note">Calls to {info.support.domain} are answered by the secretary, who puts them through to these people. When one of them calls it, they get the support desk: callers on hold, people to call back, and more.</p>
          <label className="choice">
            <input type="checkbox" checked={info.support.open} onChange={(e) => change(api.setSupportOpen(e.target.checked))} />
            Open: put callers through
          </label>
          <form className="inline" onSubmit={async (e) => { e.preventDefault(); if (await change(api.addStaff(staff))) setStaff(''); }}>
            <input value={staff} onChange={(e) => setStaff(e.target.value.trim())} placeholder="alice.com" aria-label="Domain to add to staff" autoCapitalize="none" spellCheck={false} />
            <button className="button small" disabled={!staff}>Add to staff</button>
          </form>
          <ul className="plain">
            {info.support.staff.map((s) => (
              <li key={s.domain}>
                <span>{s.domain}<small>{[s.admin ? 'Admin' : '', s.on ? '' : 'Switched their support calls off'].filter(Boolean).join(', ')}</small></span>
                {!s.admin && <button className="text-button" onClick={() => change(api.removeStaff(s.domain))}>Remove</button>}
              </li>
            ))}
          </ul>
        </section>
      )}

      <section>
        <h2>Banned domains</h2>
        <form className="inline" onSubmit={async (e) => { e.preventDefault(); if (await ban(domain)) setDomain(''); }}>
          <input value={domain} onChange={(e) => setDomain(e.target.value.trim())} placeholder="example.com" aria-label="Domain to ban" autoCapitalize="none" spellCheck={false} />
          <button className="button small" disabled={!domain}>Ban</button>
        </form>
        <ul className="plain">
          {info.bans.map((d) => <li key={d}><span>{d}</span><button className="text-button" onClick={() => change(api.unban(d))}>Unban</button></li>)}
        </ul>
      </section>

      <section>
        <h2>Accounts ({info.accounts.length})</h2>
        <input className="search" type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Find a domain" aria-label="Find a domain" />
        <ul className="plain">
          {accounts.map((a) => (
            <li key={a.domain}>
              <span>{a.domain}<small>Joined {when(a.createdAt)}, {a.devices} {a.devices === 1 ? 'device' : 'devices'}{a.lastSeen ? `, last seen ${when(a.lastSeen)}` : ''}</small></span>
              <button className="text-button danger" onClick={() => ban(a.domain)}>Ban</button>
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}
