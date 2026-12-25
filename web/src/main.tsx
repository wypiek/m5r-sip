import '@fontsource-variable/archivo/wdth.css';
import { StrictMode, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import type { Me } from '../../server/src/protocol.ts';
import { api, ApiError } from './api.ts';
import { CallScreen } from './CallScreen.tsx';
import { Home } from './Home.tsx';
import { Phone } from './phone.ts';
import { SignIn } from './SignIn.tsx';
import { unlockSound } from './sounds.ts';
import './style.css';

const phone = new Phone();
for (const event of ['pointerdown', 'keydown']) addEventListener(event, unlockSound, { passive: true });

function App() {
  /** undefined: don't know yet. null: signed out. */
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [problem, setProblem] = useState('');
  const state = useSyncExternalStore(phone.subscribe, phone.snapshot);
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
    phone.start();
    return () => phone.stop();
  }, [domain]);

  useEffect(() => {
    if (!problem) return;
    const timer = setTimeout(() => setProblem(''), 6000);
    return () => clearTimeout(timer);
  }, [problem]);

  useEffect(() => {
    document.title = state.call.phase === 'incoming' ? `${state.call.peer} is calling` : 'M5R';
  }, [state.call]);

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

  return (
    <>
      {me === null && <SignIn onDone={() => void act(Promise.resolve())} />}
      {me && <Home me={me} phone={phone} online={state.online} act={act} />}
      {me && <CallScreen state={state} phone={phone} nameOf={(d) => me.contacts.find((c) => c.domain === d)?.name ?? ''} />}
      {problem && <p className="toast" role="alert">{problem}</p>}
    </>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
