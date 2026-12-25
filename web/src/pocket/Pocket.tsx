import { BookUser, Clock, MessageSquare, Phone as PhoneIcon, Settings as SettingsIcon, ShieldUser, Video } from 'lucide-react';
import { useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import { Admin } from '../Admin.tsx';
import { api } from '../api.ts';
import { ChatsView } from '../ChatsView.tsx';
import { Calls, Notices, People, type Desk } from '../desk/Desk.tsx';
import { Telephone } from '../desk/Telephone.tsx';
import { Face } from '../Face.tsx';
import { onNative, tellNative } from '../native.ts';
import { go, linkTo } from '../router.ts';
import { Settings } from '../Settings.tsx';
import { closeTopLayer, useBack } from '../ui.tsx';
import './pocket.css';

/** On a phone: the telephone and the address book, one at a time. */
export function Pocket({ me, phone, chats, state, chatState, unread, path, act, nameOf, query, setQuery }: ComponentProps<typeof Desk>) {
  const [person, setPerson] = useState<string | null>(null);
  const book = { me, phone, act, chosen: '', choose: setPerson };

  useEffect(() => onNative((msg) => {
    if (msg.t !== 'back' || closeTopLayer()) return;
    if (path.startsWith('/chats/')) go('/chats');
    else if (path !== '/') go('/');
    else tellNative({ t: 'background' });
  }), [path]);
  useEffect(() => setPerson(null), [path, state.call.phase]);
  useEffect(watchBars, []);
  useEffect(() => {
    const onPress = (e: PointerEvent) => (e.target as Element).closest('.key:enabled, .tabs a, .listing') && tellNative({ t: 'tick' });
    addEventListener('pointerdown', onPress);
    return () => removeEventListener('pointerdown', onPress);
  }, []);

  const tab = (to: string, icon: ReactNode, label: string, badge = 0) => (
    <a {...linkTo(to)} draggable={false} aria-current={(to === '/' ? path === '/' : path.startsWith(to)) ? 'page' : undefined}>
      {icon}{label}{badge > 0 && <span className="badge" aria-label={`${badge} unread`}>{badge > 99 ? '99+' : badge}</span>}
    </a>
  );

  return (
    <div className={`pocket${path === '/' ? ' on-phone' : ''}${path.startsWith('/chats/') ? ' in-chat' : ''}`}>
      <Telephone
        {...{ me, state, phone, nameOf, query }} onType={setQuery} away={path !== '/'} onAdd={setPerson}
        corner={(
          <div className="corner">
            {me.admin && <a className="icon-button" {...linkTo('/admin')} aria-label="Admin"><ShieldUser size={24} /></a>}
            <a className="icon-button" {...linkTo('/settings')} aria-label="Settings"><SettingsIcon size={24} /></a>
          </div>
        )}
      />
      <Notices me={me} />
      {path !== '/' && (
        <div className="sheet" key={path.split('/')[1]}>
          {path.startsWith('/chats') ? <ChatsView {...{ path, me, chats, phone, nameOf, act }} state={chatState} />
            : path === '/calls' ? <Calls {...book} nameOf={nameOf} />
              : path === '/settings' ? <Settings me={me} act={act} onClose={() => go('/')} onCall={(d) => phone.dial(d, false)} />
                : path === '/admin' && me.admin ? <Admin act={act} />
                  : <People {...book} nameOf={nameOf} filter="" />}
        </div>
      )}
      <nav className="tabs" aria-label="Main">
        {tab('/', <PhoneIcon size={22} />, 'Phone')}
        {tab('/people', <BookUser size={22} />, 'People')}
        {tab('/calls', <Clock size={22} />, 'Calls')}
        {tab('/chats', <MessageSquare size={22} />, 'Chats', unread)}
      </nav>
      {person && <Person key={person} domain={person} {...{ me, phone, act, nameOf }} onClose={() => setPerson(null)} />}
    </div>
  );
}

/** Someone's index card, pulled up from the bottom. */
function Person({ domain, me, phone, act, nameOf, onClose }: { domain: string; onClose(): void } & Pick<ComponentProps<typeof Desk>, 'me' | 'phone' | 'act' | 'nameOf'>) {
  const contact = me.contacts.find((c) => c.domain === domain);
  const own = nameOf(domain);
  const [name, setName] = useState(own);
  useEffect(() => setName(own), [own]);
  const blocked = me.blocks.includes(domain);
  useBack(onClose);
  const call = (video: boolean) => {
    onClose();
    void phone.dial(domain, video);
  };
  return (
    <div className="scrim" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <section className="person" role="dialog" aria-modal="true" aria-label={own || domain}>
        <div className="person-head"><Face domain={domain} name={own} /><div><h2>{own || domain}</h2>{own && <p>{domain}</p>}</div></div>
        <div className="keys">
          <button className="key green full" onClick={() => call(false)}><PhoneIcon /><span>Call</span></button>
          <button className="key" onClick={() => call(true)}><Video /><span>Video call</span></button>
          <button className="key" onClick={() => { onClose(); go(`/chats/@${domain}`); }}><MessageSquare /><span>Message</span></button>
        </div>
        {domain !== me.domain && (
          <>
            <form className="inline" onSubmit={async (e) => { e.preventDefault(); if (await act(api.putContact(domain, name))) onClose(); }}>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" aria-label={`Name for ${domain}`} maxLength={80} />
              <button className="button small" disabled={!!contact && name === own}>{contact ? 'Rename' : 'Add to book'}</button>
            </form>
            <div className="row-links">
              {contact && <button className="text-button" onClick={async () => { if (await act(api.deleteContact(domain))) onClose(); }}>Remove from book</button>}
              <button className="text-button" onClick={() => act(blocked ? api.unblock(domain) : api.block(domain))}>{blocked ? 'Unblock' : 'Block'}</button>
            </div>
          </>
        )}
      </section>
    </div>
  );
}

/** Keeps the bars of the system or the browser in the colour of whatever touches them. */
function watchBars() {
  const colorAt = (y: number) => {
    const mix = [0, 0, 0];
    let left = 1; // How much of what lies further down still shines through.
    for (const el of document.elementsFromPoint(innerWidth / 2, y)) {
      const [r, g, b, a = 1] = getComputedStyle(el).backgroundColor.match(/[\d.]+/g)!.map(Number) as [number, number, number, number?];
      [r, g, b].forEach((n, i) => { mix[i]! += n * a * left; });
      left *= 1 - a;
      if (left === 0) break;
    }
    return `#${mix.map((n) => Math.round(n).toString(16).padStart(2, '0')).join('')}`;
  };
  const themeColor = document.querySelector<HTMLMetaElement>('meta[name=theme-color]')!;
  let last = '';
  let timer = 0;
  const look = () => {
    const msg = { t: 'bars' as const, top: colorAt(1), bottom: colorAt(innerHeight - 2) };
    if (last === (last = JSON.stringify(msg))) return;
    tellNative(msg);
    themeColor.content = msg.top;
  };
  const soon = () => {
    requestAnimationFrame(look);
    clearTimeout(timer);
    timer = window.setTimeout(look, 320); // Once everything has slid and faded into place.
  };
  const observer = new MutationObserver(soon);
  observer.observe(document.body, { subtree: true, childList: true, attributeFilter: ['class'] });
  const night = matchMedia('(prefers-color-scheme: dark)');
  night.addEventListener('change', soon);
  addEventListener('resize', soon);
  soon();
  return () => {
    observer.disconnect();
    themeColor.content = '#0b0d08';
    clearTimeout(timer);
    night.removeEventListener('change', soon);
    removeEventListener('resize', soon);
  };
}
