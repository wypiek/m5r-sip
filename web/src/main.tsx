import '@fontsource-variable/archivo/wdth.css';
import { StrictMode, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import type { Me } from '../../server/src/protocol.ts';
import { api, ApiError } from './api.ts';
import { CallScreen } from './CallScreen.tsx';
import { Admin } from './Admin.tsx';
import { Chats } from './chats.ts';
import { ChatsView, summary, titleOf } from './ChatsView.tsx';
import { Home } from './Home.tsx';
import { Pocket } from './pocket/Pocket.tsx';
import { nativeApp, onNative, tellNative } from './native.ts';
import { renewPush } from './notifications.ts';
import { Phone } from './phone.ts';
import { Desk, DeskSignIn } from './desk/Desk.tsx';
import { go, usePath } from './router.ts';
import { Shell } from './Shell.tsx';
import { SignIn } from './SignIn.tsx';
import { unlockSound } from './sounds.ts';
import './style.css';

const phone = new Phone();
const chats = new Chats();
phone.onEvent = (msg) => chats.onEvent(msg);

/** Opened through a shared link: /@alice.com */
const linked = /^\/@([^/]+)$/.exec(decodeURIComponent(location.pathname))?.[1] ?? '';

for (const event of ['pointerdown', 'keydown']) addEventListener(event, unlockSound, { passive: true });

function App() {
  /** undefined: don't know yet. null: signed out. */
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [problem, setProblem] = useState('');
  const state = useSyncExternalStore(phone.subscribe, phone.snapshot);
  const chatState = useSyncExternalStore(chats.subscribe, chats.snapshot);
  const path = usePath();
  const [query, setQuery] = useState(linked);
  const latest = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const next = await api.me();
      if (mine === latest.current) setMe(next);
    } catch (err) {
      // Anything but a clear "no" may be a hiccup, so keep what is on screen.
      if (err instanceof ApiError && err.status === 401 && mine === latest.current) setMe(null);
      else throw err;
    }
  }, []);

  useEffect(() => {
    const quietly = () => void refresh().catch(() => {});
    phone.onChanged = quietly;
    phone.onTrouble = quietly;
    quietly();
  }, [refresh]);

  // Nothing loaded yet and the server is unreachable: keep trying.
  useEffect(() => {
    if (me !== undefined) return;
    const timer = setInterval(() => refresh().catch(() => setProblem("Can't reach M5R. Trying again.")), 3000);
    return () => clearInterval(timer);
  }, [me, refresh]);

  const domain = me?.domain;
  useEffect(() => {
    if (!domain) return;
    chats.reset(domain);
    void chats.refresh();
    phone.start();
    renewPush();
    if (location.pathname.startsWith('/@') || location.search) go('/', { replace: true });
    return () => phone.stop();
  }, [domain]);
  useEffect(() => {
    phone.pushOn = !!me?.push;
  }, [me?.push]);

  useEffect(() => {
    if (!problem) return;
    const timer = setTimeout(() => setProblem(''), 6000);
    return () => clearTimeout(timer);
  }, [problem]);

  const unread = chatState.list?.reduce((sum, c) => sum + (c.muted ? 0 : c.unread), 0) ?? 0;
  useEffect(() => {
    document.title = state.call.phase === 'incoming' ? `${state.call.peer} is calling` : unread ? `(${unread}) M5R` : 'M5R';
  }, [state.call, unread]);
  const nameOf = (d: string) => me?.contacts.find((c) => c.domain === d)?.name ?? '';

  // --- When this page runs inside one of the apps
  useEffect(() => onNative((msg) => {
    if (msg.t === 'answer') phone.answerCall(msg.callId);
    if (msg.t === 'hangup') phone.hangup();
    if (msg.t === 'mute') phone.toggleMute();
    if (msg.t !== 'open') return;
    const person = /^\/@([^/]+)$/.exec(msg.path)?.[1];
    if (person) setQuery(decodeURIComponent(person));
    go(person ? '/' : msg.path);
  }), []);
  useEffect(() => {
    if (me !== undefined) tellNative({ t: 'me', domain: domain ?? null });
  }, [me === undefined, domain]);
  useEffect(() => tellNative({ t: 'unread', count: unread }), [unread]);
  const { call } = state;
  const phase = call.phase === 'over' ? 'idle' : call.phase === 'answering' ? 'outgoing' : call.phase;
  const callId = 'callId' in call ? call.callId : null;
  const peer = 'peer' in call ? call.peer : '';
  const video = 'video' in call ? call.video : call.phase === 'live' && (call.remoteVideo || !!state.camera);
  const peerName = nameOf(peer);
  const card = nativeApp === 'desktop' ? { muted: state.muted, since: call.phase === 'live' ? call.since : null } : {};
  useEffect(() => {
    tellNative({ t: 'call', phase, callId, peer, name: peerName, video, ...card });
  }, [phase, callId, peer, peerName, video, card.muted, card.since]);
  useEffect(() => {
    // Open panels lie on top of everything, and nobody could answer.
    if (phase !== 'idle') document.querySelectorAll<HTMLDialogElement>('dialog[open]').forEach((d) => d.close());
  }, [phase === 'idle']);
  useEffect(() => {
    chats.onNews = (message) => {
      const chat = chats.find(message.chatId);
      if (chat && domain) tellNative({ t: 'message', chatId: chat.id, title: titleOf(chat, nameOf), body: summary(message, chat, domain, nameOf).slice(0, 200) });
    };
  });

  /** Do something, reload, and say so if it did not work. */
  const act = useCallback(async (work: Promise<unknown>) => {
    try {
      await work;
      await refresh();
      return true;
    } catch (err) {
      setProblem((err as Error).message);
      return false;
    }
  }, [refresh]);

  if (nativeApp) {
    const App = nativeApp === 'desktop' ? Desk : Pocket;
    return (
      <>
        {me === null && <DeskSignIn><SignIn onDone={() => void act(Promise.resolve())} calling={linked} /></DeskSignIn>}
        {me && <App {...{ me, phone, chats, state, chatState, unread, path, act, nameOf, query, setQuery }} />}
        {problem && <p className="toast" role="alert">{problem}</p>}
      </>
    );
  }
  return (
    <>
      {me === null && <SignIn onDone={() => void act(Promise.resolve())} calling={linked} />}
      {me && (
        <Shell me={me} online={state.online} unread={unread} path={path} act={act}>
          {path.startsWith('/chats')
            ? <ChatsView path={path} me={me} chats={chats} state={chatState} phone={phone} nameOf={nameOf} act={act} />
            : path === '/admin' && me.admin
              ? <Admin act={act} />
              : <Home me={me} phone={phone} act={act} query={query} setQuery={setQuery} />}
        </Shell>
      )}
      {me && <CallScreen state={state} phone={phone} nameOf={nameOf} />}
      {problem && <p className="toast" role="alert">{problem}</p>}
    </>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
