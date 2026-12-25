import '@fontsource-variable/archivo/wdth.css';
import { StrictMode, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import type { Me } from '../../server/src/protocol.ts';
import { api, ApiError } from './api.ts';
import { Chats } from './chats.ts';
import { summary, titleOf, type Names } from './ChatsView.tsx';
import { useLook } from './look.ts';
import { nativeApp, onNative, tellNative } from './native.ts';
import { renewPush } from './notifications.ts';
import { people } from './people.ts';
import { Phone } from './phone.ts';
import './style.css';
import { Desk, DeskSignIn } from './desk/Desk.tsx';
import { Pocket } from './pocket/Pocket.tsx';
import { go, usePath } from './router.ts';
import { SignIn } from './SignIn.tsx';
import { unlockSound } from './sounds.ts';

const phone = new Phone();
const chats = new Chats();
phone.onEvent = (msg) => {
  if (msg.t === 'person') return people.put(msg.person);
  if (msg.t === 'hello') people.refresh();
  chats.onEvent(msg);
};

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
    document.title = state.call.phase === 'incoming' ? `${nameOf.full(state.call.peer)} is calling` : unread ? `(${unread}) M5R` : 'M5R';
  }, [state.call, unread]);
  useSyncExternalStore(people.subscribe, people.snapshot);
  const saved = (d: string) => me?.contacts.find((c) => c.domain === d)?.name ?? '';
  const nameOf: Names = Object.assign((d: string) => saved(d) || people.get(d)?.name || '', {
    full(d: string) {
      const own = saved(d) ? '' : people.get(d)?.name;
      if (own && d === me?.support) return own;
      return saved(d) || (own ? `${own} (${d})` : d);
    },
  });
  useEffect(() => () => people.reset(), [domain]);
  // Our own name and picture may have been changed on another device.
  useEffect(() => {
    if (me) people.put({ domain: me.domain, name: me.name, photo: me.photo });
  }, [me?.domain, me?.name, me?.photo]);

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
  const phase = call.phase === 'over' ? 'idle' : call.phase === 'answering' ? 'outgoing'
    // The apps only need to know that the microphone is in use.
    : call.phase === 'desk' || call.phase === 'voicemail' ? 'live' : call.phase;
  const callId = 'callId' in call ? call.callId : null;
  const peer = 'peer' in call ? call.peer : '';
  const video = 'video' in call ? call.video : call.phase === 'live' && (call.remoteVideo || !!state.camera);
  const via = call.phase === 'incoming' && call.via;
  const peerName = via ? `Support: ${nameOf.full(peer)}` : nameOf(peer) && nameOf.full(peer);
  const card = nativeApp === 'desktop' ? { muted: state.muted, since: call.phase === 'live' || call.phase === 'desk' ? call.since : null } : {};
  useEffect(() => {
    tellNative({ t: 'call', phase, callId, peer, name: peerName, video, ...card });
  }, [phase, callId, peer, peerName, video, card.muted, card.since]);
  useEffect(() => {
    // An open picture lies on top of everything, and nobody could answer.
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

  const Look = useLook() === 'desk' ? Desk : Pocket;
  return (
    <>
      {me === null && <DeskSignIn><SignIn onDone={() => void act(Promise.resolve())} calling={linked} /></DeskSignIn>}
      {me && <Look {...{ me, phone, chats, state, chatState, unread, path, act, nameOf, query, setQuery }} />}
      {problem && <p className="toast" role="alert">{problem}</p>}
    </>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
