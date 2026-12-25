import { ArrowDownLeft, ArrowUpRight, Phone as PhoneIcon, Settings as SettingsIcon, Video } from 'lucide-react';
import { useState } from 'react';
import type { HistoryEntry, Me } from '../../server/src/protocol.ts';
import { api } from './api.ts';
import { DomainField } from './FitDomain.tsx';
import type { Phone } from './phone.ts';
import { Settings } from './Settings.tsx';
import { useDisplaySize } from './ui.tsx';

const OUTCOME: Record<HistoryEntry['outcome'], string> = {
  answered: '', missed: 'Missed', declined: 'Declined', cancelled: 'Cancelled',
  'no-answer': 'No answer', busy: 'Busy', unavailable: 'Unavailable',
};

export function duration(seconds: number) {
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, Math.floor(seconds) % 60];
  const two = (n: number) => String(n).padStart(2, '0');
  return h ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

function when(ms: number) {
  const date = new Date(ms);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const recent = now.getTime() - ms < 6 * 86_400_000;
  return date.toLocaleDateString([], recent ? { weekday: 'short' } : { day: 'numeric', month: 'short' });
}

export function Home({ me, phone, online, act }: {
  me: Me;
  phone: Phone;
  online: boolean;
  act(work: Promise<unknown>): Promise<boolean>;
}) {
  const [query, setQuery] = useState('');
  const [settings, setSettings] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const size = useDisplaySize();

  const dial = (domain: string, video = false) => domain && phone.dial(domain, video);
  const names = new Map(me.contacts.map((c) => [c.domain, c.name]));
  const q = query.toLowerCase();
  const matches = me.contacts.filter((c) => c.domain.includes(q) || c.name.toLowerCase().includes(q));
  const contacts = matches.length ? matches : me.contacts;

  const row = (key: string, domain: string, detail: React.ReactNode, video: boolean) => (
    <Row
      key={key} domain={domain} name={names.get(domain)} detail={detail}
      blocked={me.blocks.includes(domain)} act={act}
      open={open === key} onToggle={() => setOpen(open === key ? null : key)}
      onCall={(v) => dial(domain, v ?? video)}
    />
  );

  return (
    <div className="page">
      <header className="bar">
        <span className="logo">M5R</span>
        <span className="self">
          <span className={online ? 'light on' : 'light'} />
          {online ? <span><b>{me.domain}</b> can be called</span> : <span>Reconnecting</span>}
        </span>
        <button className="icon-button" onClick={() => setSettings(true)} aria-label="Settings"><SettingsIcon size={22} /></button>
      </header>

      {me.releaseAt && (
        <p className="warning">
          The DNS record for {me.domain} is gone. Put it back before {new Date(me.releaseAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} or
          M5R will let go of the domain. You can find the record in Settings.
        </p>
      )}

      <main>
        <form className="dialler" onSubmit={(e) => { e.preventDefault(); dial(query); }}>
          <DomainField label="Domain to call" value={query} onChange={setQuery} max={size} autoFocus />
          <div className="actions">
            <button className="button call" disabled={!query}><PhoneIcon size={20} /> Call</button>
            <button type="button" className="button" disabled={!query} onClick={() => dial(query, true)}><Video size={20} /> Video call</button>
          </div>
        </form>

        <div className="lists">
          <section aria-labelledby="contacts">
            <h2 id="contacts">Contacts</h2>
            {contacts.length
              ? <ul>{contacts.map((c) => row(`c${c.domain}`, c.domain, c.name ? c.domain : null, false))}</ul>
              : <p className="empty">Nobody saved yet. After a call, select it under Recent to add the person here.</p>}
          </section>
          <section aria-labelledby="recent">
            <h2 id="recent">
              Recent
              {me.history.length > 0 && <button className="text-button" onClick={() => act(api.clearHistory())}>Clear</button>}
            </h2>
            {me.history.length
              ? <ul>{me.history.slice(0, 50).map((h) => row(`h${h.id}`, h.peer, <Recent h={h} />, h.video))}</ul>
              : <p className="empty">Calls you make and receive show up here.</p>}
          </section>
        </div>
      </main>
      {settings && <Settings me={me} act={act} onClose={() => setSettings(false)} />}
    </div>
  );
}

function Recent({ h }: { h: HistoryEntry }) {
  const Arrow = h.direction === 'in' ? ArrowDownLeft : ArrowUpRight;
  return (
    <span className={h.outcome === 'missed' ? 'recent missed' : 'recent'}>
      <Arrow size={16} aria-label={h.direction === 'in' ? 'Incoming' : 'Outgoing'} />
      {OUTCOME[h.outcome] || duration(h.duration)}
      <time dateTime={new Date(h.startedAt).toISOString()}>{when(h.startedAt)}</time>
    </span>
  );
}

function Row({ domain, name, detail, blocked, open, onToggle, onCall, act }: {
  domain: string;
  /** undefined if not a contact, '' if saved without a name. */
  name: string | undefined;
  detail: React.ReactNode;
  blocked: boolean;
  open: boolean;
  onToggle(): void;
  onCall(video?: boolean): void;
  act(work: Promise<unknown>): Promise<boolean>;
}) {
  const [draft, setDraft] = useState(name ?? '');
  const saved = name !== undefined;
  return (
    <li className={open ? 'row open' : 'row'}>
      <div className="row-top">
        <button className="row-main" onClick={onToggle} aria-expanded={open}>
          <span className="row-title">{name || domain}</span>
          {detail && <span className="row-detail">{detail}</span>}
        </button>
        <button className="icon-button go" onClick={() => onCall()} aria-label={`Call ${name || domain}`}><PhoneIcon size={20} /></button>
      </div>
      {open && (
        <div className="row-more">
          <form onSubmit={async (e) => { e.preventDefault(); if (await act(api.putContact(domain, draft))) onToggle(); }}>
            <input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Name" aria-label={`Name for ${domain}`} maxLength={80} />
            <button className="button small">{saved ? 'Rename' : 'Add to contacts'}</button>
          </form>
          <div className="row-links">
            <button className="text-button" onClick={() => onCall(true)}>Video call</button>
            {saved && <button className="text-button" onClick={() => act(api.deleteContact(domain))}>Remove contact</button>}
            <button className="text-button" onClick={() => act(blocked ? api.unblock(domain) : api.block(domain))}>{blocked ? 'Unblock' : 'Block'}</button>
          </div>
        </div>
      )}
    </li>
  );
}
