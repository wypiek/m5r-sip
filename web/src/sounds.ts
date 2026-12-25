let ctx: AudioContext | null = null;
let stopCurrent: (() => void) | null = null;

/** Browsers only let a page make noise after it was clicked, so grab that chance. */
export function unlockSound() {
  ctx ??= new AudioContext();
  if (ctx.state === 'suspended') void ctx.resume();
}

type Note = [at: number, freq: number, length: number];

const PATTERNS = {
  // A rising three-note figure, twice, then a pause.
  ring: { every: 3000, gain: 0.22, notes: [[0, 587, 0.16], [0.17, 740, 0.16], [0.34, 988, 0.34], [0.9, 587, 0.16], [1.07, 740, 0.16], [1.24, 988, 0.34]] },
  ringback: { every: 4000, gain: 0.05, notes: [[0, 425, 1]] },
  over: { every: 0, gain: 0.08, notes: [[0, 494, 0.12], [0.14, 370, 0.2]] },
} satisfies Record<string, { every: number; gain: number; notes: Note[] }>;

export function play(name: keyof typeof PATTERNS) {
  stopSound();
  if (!ctx) return;
  const audio = ctx;
  const { every, gain, notes } = PATTERNS[name];
  const out = audio.createGain();
  out.gain.value = gain;
  out.connect(audio.destination);

  const once = () => {
    if (audio.state !== 'running') return;
    for (const [at, freq, length] of notes) {
      const osc = audio.createOscillator();
      const env = audio.createGain();
      const start = audio.currentTime + at;
      osc.type = 'triangle';
      osc.frequency.value = freq;
      env.gain.setValueAtTime(0, start);
      env.gain.linearRampToValueAtTime(1, start + 0.015);
      env.gain.setValueAtTime(1, start + length - 0.05);
      env.gain.linearRampToValueAtTime(0, start + length);
      osc.connect(env).connect(out);
      osc.start(start);
      osc.stop(start + length);
    }
  };
  once();
  if (!every) return;
  const timer = setInterval(once, every);
  stopCurrent = () => {
    clearInterval(timer);
    out.disconnect();
  };
}

export function stopSound() {
  stopCurrent?.();
  stopCurrent = null;
}
