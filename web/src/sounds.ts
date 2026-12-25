import type { Clip } from '../../server/src/clips.ts';
import { nativeApp } from './native.ts';
import ringtone from './ring.mp3?url&no-inline';

const CLIPS = import.meta.glob<string>('./voice/*.mp3', { eager: true, query: '?url&no-inline', import: 'default' });

let ctx: AudioContext | null = null;
let stopCurrent: (() => void) | null = null;

/** By address. */
const recordings = new Map<string, AudioBuffer>();
async function load(url: string) {
  const known = recordings.get(url);
  if (known) return known;
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const recording = await ctx!.decodeAudioData(await res.arrayBuffer());
    recordings.set(url, recording);
    return recording;
  } catch {
    return null;
  }
}

/** Browsers only let a page make noise once it was clicked, so grab that chance. */
export function unlockSound() {
  if (!ctx) {
    ctx = new AudioContext();
    void load(ringtone); // There is no time for this once it has to ring.
  }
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
  /** Someone is calling you. This is only heard if the ringtone can't be loaded. */
  ring: {
    every: 2800, gain: 0.45, wave: 'triangle', vibrate: [500, 200, 500],
    notes: [[0, 587, 0.16], [0.17, 740, 0.16], [0.34, 988, 0.34], [0.85, 587, 0.16], [1.02, 740, 0.16], [1.19, 988, 0.5]],
  },
  /** You are calling someone: the usual long tone, one second in four. */
  ringback: { every: 4000, gain: 0.16, wave: 'sine', notes: [[0, 425, 1]] },
  /** Waiting for the secretary to get someone: a slow broken chord, over and over. */
  hold: {
    every: 9600, gain: 0.1, wave: 'triangle',
    notes: [[0, 262, 1.1], [0.6, 330, 1.1], [1.2, 392, 1.1], [1.8, 494, 1.6], [2.4, 392, 1.1], [3, 330, 1.4], [4.8, 220, 1.1], [5.4, 262, 1.1], [6, 330, 1.1], [6.6, 392, 1.6], [7.2, 330, 1.1], [7.8, 262, 1.5]],
  },
  tone: { every: 0, gain: 0.25, wave: 'sine', notes: [[0, 1000, 0.4]] },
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

  let tune: AudioBufferSourceNode | null = null;
  const once = () => {
    if (pattern.vibrate) navigator.vibrate?.(pattern.vibrate);
    if (audio.state === 'running' && !tune) sound(audio, out, pattern);
  };
  const ringing = name === 'ring' ? recordings.get(ringtone) : null;
  if (ringing) {
    tune = audio.createBufferSource();
    tune.buffer = ringing;
    tune.loop = true;
    tune.connect(out);
    tune.start(); // If the page may not make noise yet, this waits until it may.
  }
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
    tune?.stop();
    out.disconnect();
    if (pattern.vibrate) navigator.vibrate?.(0);
  };
}

export function stopSound() {
  stopCurrent?.();
  stopCurrent = null;
}

/** Play recordings of the secretary one after another. Resolves when she is done, or `signal` cuts her off. */
export async function say(clips: Clip[], signal: AbortSignal) {
  unlockSound();
  const audio = ctx!;
  const loading = clips.map((clip) => load(CLIPS[`./voice/${clip}.mp3`]!));
  for (const next of loading) {
    const buffer = await next;
    if (signal.aborted) return;
    if (!buffer || audio.state !== 'running') continue;
    await new Promise<void>((done) => {
      const source = audio.createBufferSource();
      source.buffer = buffer;
      source.connect(audio.destination);
      source.onended = () => done();
      signal.addEventListener('abort', () => source.stop(), { once: true });
      source.start();
    });
    if (signal.aborted) return;
  }
}

const ROWS = [697, 770, 852, 941];
const COLUMNS = [1209, 1336, 1477];
/** The two tones that every keypad makes. */
export function keyTone(key: string) {
  unlockSound();
  const at = '123456789*0#'.indexOf(key);
  if (at < 0 || ctx!.state !== 'running') return;
  const out = ctx!.createGain();
  out.gain.value = 0.09;
  out.connect(ctx!.destination);
  sound(ctx!, out, { every: 0, gain: 1, wave: 'sine', notes: [[0, ROWS[Math.floor(at / 3)]!, 0.14], [0, COLUMNS[at % 3]!, 0.14]] });
}
