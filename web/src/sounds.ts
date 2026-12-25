import { nativeApp } from './native.ts';

let ctx: AudioContext | null = null;
let stopCurrent: (() => void) | null = null;

/** Browsers only let a page make noise once it was clicked, so grab that chance. */
export function unlockSound() {
  ctx ??= new AudioContext();
  if (ctx.state !== 'running') void ctx.resume().catch(() => {});
}

/** For `useSyncExternalStore`: whether a call would be heard, or the page still needs a click. */
export const canRing = () => ctx?.state === 'running';
export function onSoundChange(fn: () => void) {
  unlockSound();
  ctx!.addEventListener('statechange', fn);
  return () => ctx!.removeEventListener('statechange', fn);
}

type Note = [at: number, freq: number, length: number];
type Pattern = { every: number; gain: number; wave: OscillatorType; notes: Note[]; vibrate?: number[] };

const PATTERNS = {
  /** Someone is calling you: a rising figure, twice, then a pause. */
  ring: {
    every: 2800, gain: 0.45, wave: 'triangle', vibrate: [500, 200, 500],
    notes: [[0, 587, 0.16], [0.17, 740, 0.16], [0.34, 988, 0.34], [0.85, 587, 0.16], [1.02, 740, 0.16], [1.19, 988, 0.5]],
  },
  /** You are calling someone: the usual long tone, one second in four. */
  ringback: { every: 4000, gain: 0.16, wave: 'sine', notes: [[0, 425, 1]] },
  message: { every: 0, gain: 0.15, wave: 'triangle', notes: [[0, 784, 0.09], [0.09, 1047, 0.14]] },
  over: { every: 0, gain: 0.15, wave: 'triangle', notes: [[0, 494, 0.12], [0.14, 370, 0.2]] },
} satisfies Record<string, Pattern>;

function sound(audio: AudioContext, out: AudioNode, { wave, notes }: Pattern) {
  for (const [at, freq, length] of notes) {
    const osc = audio.createOscillator();
    const env = audio.createGain();
    const start = audio.currentTime + 0.02 + at;
    osc.type = wave;
    osc.frequency.value = freq;
    env.gain.setValueAtTime(0, start);
    env.gain.linearRampToValueAtTime(1, start + 0.015);
    env.gain.setValueAtTime(1, start + length - 0.05);
    env.gain.linearRampToValueAtTime(0, start + length);
    osc.connect(env).connect(out);
    osc.start(start);
    osc.stop(start + length);
  }
}

export function play(name: keyof typeof PATTERNS) {
  const pattern: Pattern = PATTERNS[name];
  // A message arriving must not cut off the ringing.
  if (name !== 'message') stopSound();
  // The Android app rings by itself, with the phone's own ringtone and volume.
  if (nativeApp === 'android' && (name === 'ring' || (name === 'message' && document.hidden))) return;
  // Some browsers allow sound without a click, for instance in an installed app.
  unlockSound();
  const audio = ctx!;
  const out = audio.createGain();
  out.gain.value = pattern.gain;
  out.connect(audio.destination);

  const once = () => {
    if (pattern.vibrate) navigator.vibrate?.(pattern.vibrate);
    if (audio.state === 'running') sound(audio, out, pattern);
  };
  once();
  if (!pattern.every) return;

  let timer = setInterval(once, pattern.every);
  // Clicked while it was ringing silently: start right away.
  const onState = () => {
    if (audio.state !== 'running') return;
    clearInterval(timer);
    once();
    timer = setInterval(once, pattern.every);
  };
  audio.addEventListener('statechange', onState);
  stopCurrent = () => {
    clearInterval(timer);
    audio.removeEventListener('statechange', onState);
    out.disconnect();
    if (pattern.vibrate) navigator.vibrate?.(0);
  };
}

export function stopSound() {
  stopCurrent?.();
  stopCurrent = null;
}
