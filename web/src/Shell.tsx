import { Settings as SettingsIcon, ShieldUser } from 'lucide-react';
import { useState, useSyncExternalStore, type ReactNode } from 'react';
import type { Me } from '../../server/src/protocol.ts';
import { Logo } from './Logo.tsx';
import { linkTo } from './router.ts';
import { Settings } from './Settings.tsx';
import { canRing, onSoundChange } from './sounds.ts';
import type { Act } from './ui.tsx';

export function Shell({ me, online, unread, path, act, children }: {
  me: Me;
  online: boolean;
  unread: number;
  path: string;
  act: Act;
  children: ReactNode;
}) {
  const [settings, setSettings] = useState(false);
  // Browsers keep a page silent until it is first clicked. Say so, or the first call is missed.
  const audible = useSyncExternalStore(onSoundChange, canRing);
  const tab = (to: string, label: string, badge = 0) => (
    <a {...linkTo(to)} aria-current={(to === '/' ? path === '/' : path.startsWith(to)) ? 'page' : undefined}>
      {label}{badge > 0 && <span className="badge" aria-label={`${badge} unread`}>{badge > 99 ? '99+' : badge}</span>}
    </a>
  );
  const inChat = path.startsWith('/chats/');

  return (
    <div className={`page${path.startsWith('/chats') ? ' full' : ''}${inChat ? ' in-chat' : ''}`}>
      <header className="bar">
        <Logo />
        <nav>{tab('/', 'Calls')}{tab('/chats', 'Chats', unread)}</nav>
        <span className="self">
          <span className={online ? 'light on' : 'light'} />
          {online ? <span><b>{me.domain}</b> can be called</span> : <span>Reconnecting</span>}
        </span>
        {me.admin && <a className="icon-button" {...linkTo('/admin')} aria-label="Admin"><ShieldUser size={22} /></a>}
        <button className="icon-button" onClick={() => setSettings(true)} aria-label="Settings"><SettingsIcon size={22} /></button>
      </header>
      {!audible && <p className="hint">Click or tap anywhere once, so that M5R can ring out loud.</p>}
      {me.releaseAt && (
        <p className="warning">
          The DNS record for {me.domain} is gone. Put it back before {new Date(me.releaseAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} or
          M5R will let go of the domain. You can find the record in Settings.
        </p>
      )}
      {children}
      {settings && <Settings me={me} act={act} onClose={() => setSettings(false)} />}
    </div>
  );
}
