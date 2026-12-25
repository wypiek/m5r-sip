import { Pause, Play } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { duration } from './ui.tsx';

let playing: HTMLAudioElement | null = null;

/** A voice message. `seconds` comes from whoever recorded it, because browsers leave it out of the file. */
export function Voice({ url, seconds }: { url: string; seconds: number }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [on, setOn] = useState(false);
  const [at, setAt] = useState(0);
  const [broken, setBroken] = useState(false);
  useEffect(() => () => audio.current?.pause(), []);
  const toggle = () => {
    const el = audio.current!;
    if (!el.paused) return el.pause();
    if (playing !== el) playing?.pause(); // One at a time.
    playing = el;
    void el.play().catch((err: Error) => setBroken(err.name === 'NotSupportedError'));
  };
  return (
    <div className="voice">
      <button type="button" className="icon-button" onClick={toggle} aria-label={on ? 'Pause' : 'Play voice message'}>{on ? <Pause size={22} /> : <Play size={22} />}</button>
      <progress max={seconds} value={Math.min(at, seconds)} aria-hidden="true" />
      <time>{duration(on || at ? at : seconds)}</time>
      {broken && <a href={url} download="Voice message">This browser can’t play it. Download it instead.</a>}
      <audio
        ref={audio} src={url} preload="none"
        onPlay={() => setOn(true)} onPause={() => setOn(false)} onTimeUpdate={(e) => setAt(e.currentTarget.currentTime)}
        onEnded={() => { setOn(false); setAt(0); }}
      />
    </div>
  );
}
