import { ArrowDownLeft, ArrowUpRight, Settings as SettingsIcon, ShieldUser } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from 'react';
import type { HistoryEntry, Me } from '../../../server/src/protocol.ts';
import { Admin } from '../Admin.tsx';
import { api } from '../api.ts';
import type { Chats, ChatsState } from '../chats.ts';
import { Face } from '../Face.tsx';
import { ChatsView, dayName, sameDay, type Names } from '../ChatsView.tsx';
import { look } from '../look.ts';
import { nativeApp, type MenuItem } from '../native.ts';
import type { Phone, PhoneState } from '../phone.ts';
import { go, linkTo } from '../router.ts';
import { Settings } from '../Settings.tsx';
import { canRing, onSoundChange } from '../sounds.ts';
import { duration, ShareButton, type Act } from '../ui.tsx';
import { Handset } from './Handset.tsx';
import { openMenu } from './menu.ts';
import { Telephone } from './Telephone.tsx';
import './desk.css';

const OUTCOME: Record<HistoryEntry['outcome'], string> = {
  answered: '', missed: 'Missed', declined: 'Declined', cancelled: 'Cancelled',
  'no-answer': 'No answer', busy: 'Busy', unavailable: 'Unavailable',
};

/** On a computer: a telephone, and lying next to it, the address book. */
export function Desk({ me, phone, chats, state, chatState, unread, path, act, nameOf, query, setQuery }: {
  me: Me;
  phone: Phone;
  chats: Chats;
  state: PhoneState;
  chatState: ChatsState;
  unread: number;
  path: string;
  act: Act;
  nameOf: Names;
  query: string;
  setQuery(q: string): void;
}) {
  /** What was typed narrows down the book. What was picked from the book does not. */
  const [typed, setTyped] = useState(false);
  const choose = (domain: string) => {
    setTyped(false);
    setQuery(domain);
  };
  const book = { me, phone, act, chosen: query, choose };
  const tab = (to: string, label: ReactNode, name?: string) => (
    <a {...linkTo(to)} draggable={false} aria-label={name} title={name} aria-current={(to === '/' ? path === '/' || path === '/people' : path.startsWith(to)) ? 'page' : undefined}>{label}</a>
  );

  return (
    <div className="desk">
      <Telephone me={me} state={state} phone={phone} nameOf={nameOf} query={query} onType={(q) => { setTyped(true); setQuery(q); }} />
      <div className="sheet" id="sheet">
        <Notices me={me} />
        {path.startsWith('/chats') ? <ChatsView {...{ path, me, chats, phone, nameOf, act }} state={chatState} />
          : path === '/calls' ? <Calls {...book} nameOf={nameOf} />
            : path === '/settings' ? <Settings me={me} act={act} onClose={() => go('/')} onCall={(d) => phone.dial(d, false)} />
              : path === '/admin' && me.admin ? <Admin act={act} />
                : <People {...book} nameOf={nameOf} filter={typed ? query.toLowerCase() : ''} />}
      </div>
      <nav className="tabs" aria-label="Address book">
        {tab('/', 'People')}
        {tab('/calls', 'Calls')}
        {tab('/chats', <>Chats{unread > 0 && <span className="badge" aria-label={`${unread} unread`}>{unread > 99 ? '99+' : unread}</span>}</>)}
        <span />
        {me.admin && tab('/admin', <ShieldUser size={20} />, 'Admin')}
        {tab('/settings', <SettingsIcon size={20} />, 'Settings')}
      </nav>
    </div>
  );
}

/** What someone has to know before anything else. */
export function Notices({ me }: { me: Me }) {
  // Browsers keep a page silent until it is first clicked. Say so, or the first call is missed.
  const audible = useSyncExternalStore(onSoundChange, canRing);
  return (
    <>
      {!nativeApp && !audible && <p className="hint">Click or tap anywhere once, so that M5R can ring out loud.</p>}
      {me.releaseAt && (
        <p className="warning">
          The DNS record for {me.domain} is gone. Put it back before {new Date(me.releaseAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} or
          M5R will let go of the domain. You can find the record in Settings.
        </p>
      )}
    </>
  );
}

export function DeskSignIn({ children }: { children: ReactNode }) {
  return (
    <div className="desk signed-out">
      <section className="telephone" data-phase="idle" aria-label="M5R"><Handset /><p className="name">M5R</p></section>
      <div className="sheet">{children}</div>
    </div>
  );
}

export type Book = { me: Me; phone: Phone; act: Act; chosen: string; choose(domain: string): void };

/** One line of the book. On a computer: pick it with a click, call with a double click, more with the right button. */
function Listing({ domain, children, book, video = false }: { domain: string; children: ReactNode; book: Book; video?: boolean }) {
  const { me, phone, act, chosen, choose } = book;
  const saved = me.contacts.some((c) => c.domain === domain);
  const blocked = me.blocks.includes(domain);
  const more = async (e: MouseEvent) => {
    e.preventDefault();
    choose(domain);
    if (look() === 'pocket') return;
    const items: MenuItem[] = [
      { id: 'call', label: 'Call' }, { id: 'video', label: 'Video call' }, { id: 'message', label: 'Message' }, { id: '' },
      { id: 'copy', label: 'Copy domain' }, { id: '' },
      saved ? { id: 'remove', label: 'Remove from book' } : { id: 'add', label: 'Add to book' },
      { id: 'block', label: blocked ? 'Unblock' : 'Block' },
    ];
    switch (await openMenu(items, e.clientX, e.clientY)) {
      case 'call': return phone.dial(domain, false);
      case 'video': return phone.dial(domain, true);
      case 'message': return go(`/chats/@${domain}`);
      case 'copy': return navigator.clipboard.writeText(domain);
      case 'add': return act(api.putContact(domain, ''));
      case 'remove': return act(api.deleteContact(domain));
      case 'block': return act(blocked ? api.unblock(domain) : api.block(domain));
    }
  };
  return (
    <li>
      <button
        className="listing" aria-pressed={chosen === domain}
        onClick={() => choose(domain)} onDoubleClick={() => look() === 'desk' && phone.dial(domain, video)}
        onContextMenu={more}
      >
        {children}
      </button>
    </li>
  );
}

export function People({ filter, nameOf, ...book }: Book & { filter: string; nameOf: Names }) {
  const { me } = book;
  const contacts = me.contacts.map((c) => ({ domain: c.domain, name: nameOf(c.domain) }));
  const matches = contacts.filter((c) => c.domain.includes(filter) || c.name.toLowerCase().includes(filter));
  const letters = new Map<string, typeof contacts>();
  const sorted = (matches.length ? matches : contacts).toSorted((a, b) => (a.name || a.domain).localeCompare(b.name || b.domain));
  for (const c of sorted) {
    const letter = (c.name || c.domain)[0]!.toUpperCase();
    letters.set(letter, [...(letters.get(letter) ?? []), c]);
  }
  return (
    <main className="book">
      <header><h1>People</h1><ShareButton domain={me.domain} /></header>
      <div className="pages">
        {!sorted.length && <p className="empty">Nobody in the book yet. Type a domain on the phone, then {look() === 'pocket' ? 'choose Add to book' : 'add it below'}.</p>}
        {[...letters].map(([letter, people]) => (
          <section key={letter} className="letter">
            <h2>{letter}</h2>
            <ul>
              {people.map((c) => (
                <Listing key={c.domain} domain={c.domain} book={book}>
                  <Face domain={c.domain} name={c.name} /><b>{c.name || c.domain}</b>{c.name && <><i /><span>{c.domain}</span></>}
                </Listing>
              ))}
            </ul>
          </section>
        ))}
      </div>
      <Card {...book} nameOf={nameOf} />
    </main>
  );
}

export function Calls({ nameOf, ...book }: Book & { nameOf: Names }) {
  const { me, act } = book;
  const days: HistoryEntry[][] = [];
  for (const h of me.history.slice(0, 100)) {
    const day = days.at(-1);
    if (day && sameDay(day[0]!.startedAt, h.startedAt)) day.push(h);
    else days.push([h]);
  }
  return (
    <main className="book">
      <header><h1>Calls</h1>{me.history.length > 0 && <button className="text-button" onClick={() => act(api.clearHistory())}>Clear</button>}</header>
      <div className="pages">
        {!days.length && <p className="empty">Calls you make and receive are noted here.</p>}
        {days.map((day) => (
          <section key={day[0]!.id} className="date">
            <h2>{dayName(day[0]!.startedAt)}</h2>
            <ul>
              {day.map((h) => {
                const Arrow = h.direction === 'in' ? ArrowDownLeft : ArrowUpRight;
                return (
                  <Listing key={h.id} domain={h.peer} book={book} video={h.video}>
                    <Arrow size={16} aria-label={h.direction === 'in' ? 'Incoming' : 'Outgoing'} />
                    <b>{nameOf.full(h.peer)}</b><i />
                    <span className={h.outcome === 'missed' ? 'missed' : ''}>{OUTCOME[h.outcome] || duration(h.duration)}</span>
                    <time dateTime={new Date(h.startedAt).toISOString()}>{new Date(h.startedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</time>
                  </Listing>
                );
              })}
            </ul>
          </section>
        ))}
      </div>
      <Card {...book} nameOf={nameOf} />
    </main>
  );
}

/** The index card of whoever is on the phone's display. */
function Card({ me, act, chosen, nameOf }: Book & { nameOf: Names }) {
  const domain = chosen.toLowerCase();
  const contact = me.contacts.find((c) => c.domain === domain);
  const [name, setName] = useState('');
  const own = nameOf(domain);
  useEffect(() => setName(own), [domain, own]);
  if (!/^[^.]+(\.[^.]+)+$/.test(domain) || domain === me.domain) return null;
  const blocked = me.blocks.includes(domain);
  return (
    <form className="card" onSubmit={(e) => { e.preventDefault(); void act(api.putContact(domain, name)); }}>
      <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" aria-label={`Name for ${domain}`} maxLength={80} />
      <button className="button small" disabled={!!contact && name === own}>{contact ? 'Rename' : 'Add to book'}</button>
      {contact && <button type="button" className="text-button" onClick={() => act(api.deleteContact(domain))}>Remove</button>}
      <button type="button" className="text-button" onClick={() => act(blocked ? api.unblock(domain) : api.block(domain))}>{blocked ? 'Unblock' : 'Block'}</button>
    </form>
  );
}
