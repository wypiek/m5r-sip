import type { ClientMessage, DeskStep, EndReason, ServerMessage } from '../../server/src/protocol.ts';
import { api } from './api.ts';
import { nativeApp } from './native.ts';
import { Peer } from './peer.ts';
import { Socket } from './socket.ts';
import { keyTone, play, say, stopSound } from './sounds.ts';
import { LONGEST_MESSAGE, Tape } from './tape.ts';

export type OverReason = EndReason | 'offline' | 'mic-blocked' | 'mic-missing' | 'no-media' | 'failed' | 'sent';
/** After these, the caller may want to leave a message. */
export const CAN_LEAVE_MESSAGE: OverReason[] = ['no-answer', 'busy', 'unavailable', 'declined'];

export type CallState =
  | { phase: 'idle' }
  /** `callId` is null until the server confirms it is ringing. */
  | { phase: 'outgoing'; peer: string; video: boolean; ref: string; callId: string | null }
  | { phase: 'incoming'; peer: string; video: boolean; callId: string; /** Put through by the support domain. */ via: string | null }
  /** Picked up; waiting for the microphone and the server. */
  | { phase: 'answering'; peer: string; video: boolean; callId: string }
  | { phase: 'live'; peer: string; callId: string; since: number | null; connected: boolean; remoteVideo: boolean; remote: MediaStream }
  /** Talking to the secretary of the support domain. */
  | { phase: 'desk'; peer: string; callId: string; ref: string; since: number; step: DeskStep }
  /** Leaving a message for someone who did not answer. */
  | { phase: 'voicemail'; peer: string }
  | { phase: 'over'; peer: string; reason: OverReason; /** Instead of the usual text. */ note?: string };

/** A voice message being made. */
export type TapeState = { stage: 'recording' | 'sending' | 'failed'; since: number; problem: string };

export type PhoneState = {
  online: boolean;
  call: CallState;
  muted: boolean;
  tape: TapeState | null;
  /** Our own camera, while it is on. */
  camera: MediaStream | null;
  /** The front camera, whose picture is shown mirrored. */
  selfie: boolean;
  /** Chosen devices, by id. Missing means the system's default. */
  devices: Devices;
};

export type DeviceKind = 'mic' | 'camera' | 'speaker';
type Devices = Partial<Record<DeviceKind, string>>;
const SAVED = 'm5r-devices';
function savedDevices(): Devices {
  try {
    return JSON.parse(localStorage.getItem(SAVED) ?? '{}') as Devices;
  } catch {
    return {};
  }
}

type Ringing = { callId: string; peer: string; video: boolean; via: string | null };

function mediaProblem(err: unknown): OverReason {
  const name = err instanceof Error ? err.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'mic-blocked';
  return name === 'NotFoundError' ? 'mic-missing' : 'no-media';
}

const size = { width: { ideal: 1280 }, height: { ideal: 720 } };
/** "ideal" everywhere: a device that was unplugged falls back to another one. */
const camera = (devices: Devices, selfie: boolean) => navigator.mediaDevices.getUserMedia({
  video: { ...size, ...(devices.camera ? { deviceId: { ideal: devices.camera } } : { facingMode: { ideal: selfie ? 'user' : 'environment' } }) },
});
const microphone = async (devices: Devices) =>
  (await navigator.mediaDevices.getUserMedia({ audio: devices.mic ? { deviceId: { ideal: devices.mic } } : true })).getAudioTracks()[0]!;

/** Also over as soon as `signal` says so. */
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((done) => {
  if (signal.aborted) return done();
  const timer = setTimeout(done, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); done(); }, { once: true });
});

/** Everything about being on the phone, outside React. Subscribe with `useSyncExternalStore`. */
export class Phone {
  state: PhoneState = { online: false, call: { phase: 'idle' }, muted: false, tape: null, camera: null, selfie: true, devices: savedDevices() };
  /** Everything that is not about calls. */
  onEvent: (msg: ServerMessage) => void = () => {};
  /** The service worker shows notifications, so the page should not. */
  pushOn = false;
  onChanged: () => void = () => {};
  /** The server will not have us; the caller should check whether we are still signed in. */
  onTrouble: () => void = () => {};

  #listeners = new Set<() => void>();
  #socket: Socket;
  /** Sent once the socket is back. */
  #outbox: ClientMessage[] = [];
  #peer: Peer | null = null;
  #mic: MediaStreamTrack | null = null;
  /** Someone ringing us, whether or not the screen shows it. */
  #ringing: Ringing | null = null;
  /** Answer this call as soon as it rings here. */
  #answerNext = '';
  #overTimer = 0;
  /** Cuts off whatever is being said or recorded. */
  #talk = new AbortController();
  #tape: Tape | null = null;
  #recorded: Awaited<ReturnType<Tape['stop']>> | null = null;
  #wakeLock: WakeLockSentinel | null = null;

  constructor() {
    this.#socket = new Socket({
      message: (msg) => this.#onMessage(msg),
      down: (signedOut) => {
        this.#set({ online: false });
        // Dialled, but we never learned the call's id, so there is nothing to go back to.
        const { call } = this.state;
        if (call.phase === 'outgoing' && !call.callId && this.#mic) this.#end('offline');
        if (signedOut) this.#end('ended');
        this.onTrouble();
      },
    });
    addEventListener('beforeunload', (e) => {
      if (this.state.call.phase === 'live') e.preventDefault();
    });
    document.addEventListener('visibilitychange', () => {
      void this.#keepAwake();
      this.#sendVisible();
    });
  }

  subscribe = (fn: () => void) => {
    this.#listeners.add(fn);
    return () => void this.#listeners.delete(fn);
  };
  snapshot = () => this.state;

  start() {
    this.#socket.start();
  }
  stop() {
    this.#hangupQuietly();
    this.#socket.stop();
    this.#outbox = [];
    this.#ringing = null;
    this.#set({ online: false, call: { phase: 'idle' } });
  }

  // --- What the user can do ------------------------------------------------------

  async dial(peer: string, video: boolean) {
    const { phase } = this.state.call;
    if (phase !== 'idle' && phase !== 'over') return;
    const ref = crypto.randomUUID();
    this.#setCall({ phase: 'outgoing', peer, video, ref, callId: null });
    if (!this.#socket.ready) return this.#end('offline');
    const current = () => this.state.call.phase === 'outgoing' && this.state.call.ref === ref;
    if (!(await this.#capture(video, current))) return;
    if (!this.#socket.ready) return this.#end('offline');
    this.#send({ t: 'call', ref, to: peer, video });
  }

  async answer(video: boolean) {
    const { call } = this.state;
    if (call.phase !== 'incoming') return;
    const { callId, peer } = call;
    this.#setCall({ phase: 'answering', peer, video, callId });
    const current = () => this.state.call.phase === 'answering' && this.state.call.callId === callId;
    // If the microphone fails, #end leaves the call ringing for another try or another device.
    if (await this.#capture(video, current)) this.#send({ t: 'accept', callId });
  }

  /** Answered from outside the page, which may only just be starting. */
  answerCall(callId: string) {
    const { call } = this.state;
    if (call.phase === 'incoming' && call.callId === callId) void this.answer(call.video);
    else this.#answerNext = callId;
  }

  /** Press a key while talking to the secretary. */
  press(key: string) {
    const { call } = this.state;
    if (call.phase !== 'desk') return;
    keyTone(key);
    if (call.step.keys.some((k) => k.key === key)) this.#send({ t: 'key', callId: call.callId, key });
  }

  /** Nobody answered: record a message for them instead. */
  async leaveMessage(peer: string) {
    const { phase } = this.state.call;
    if (phase !== 'idle' && phase !== 'over') return;
    const call: CallState = { phase: 'voicemail', peer };
    this.#setCall(call);
    const current = () => this.state.call === call;
    const refused = await api.mayWrite(peer).then(() => '', (err: Error) => err.message);
    if (!current()) return;
    if (refused) return this.#over({ phase: 'over', peer, reason: 'failed', note: refused });
    if (await this.#capture(false, current)) void this.#speak(['record'], 'record');
  }

  async sendTape() {
    const { call, tape } = this.state;
    if (!tape || tape.stage === 'sending') return;
    this.#set({ tape: { ...tape, stage: 'sending' } });
    const signal = this.#talk.signal;
    try {
      this.#recorded ??= await this.#tape!.stop();
      const { id } = await api.upload(this.#recorded.file, this.#recorded.seconds);
      if (signal.aborted) return;
      // The secretary goes on from here.
      if (call.phase === 'desk') return this.#send({ t: 'recorded', callId: call.callId, file: id });
      await api.send({ to: { domain: (call as { peer: string }).peer }, body: '', files: [id], nonce: crypto.randomUUID() });
      if (!signal.aborted) this.#end('sent');
    } catch (err) {
      if (!signal.aborted) this.#set({ tape: { ...tape, stage: 'failed', problem: (err as Error).message } });
    }
  }

  /** Throw the recording away. */
  discardTape() {
    const { call } = this.state;
    if (call.phase === 'desk') {
      this.#stopTalking();
      this.#send({ t: 'key', callId: call.callId, key: '0' });
    } else if (call.phase === 'voicemail') this.hangup();
  }

  /** Hang up, cancel or decline, whichever applies. */
  hangup() {
    const { call } = this.state;
    if (call.phase === 'idle') return;
    if (call.phase === 'over') return this.#dismiss();
    if (call.phase === 'voicemail') {
      this.#release();
      return this.#dismiss();
    }
    if (call.phase === 'incoming' || call.phase === 'answering') this.#ringing = null;
    this.#hangupQuietly();
    this.#end('ended');
  }

  toggleMute() {
    const muted = !this.state.muted;
    if (this.#mic) this.#mic.enabled = !muted;
    this.#set({ muted });
  }

  /** Resolves to false if there is no camera we may use. */
  async toggleCamera(): Promise<boolean> {
    const peer = this.#peer;
    if (!peer) return true;
    if (this.state.camera) {
      this.#stopCamera();
      await peer.setVideo(null);
      return true;
    }
    const cam = await camera(this.state.devices, this.state.selfie).catch(() => null);
    if (!cam) return false;
    // The call may have ended, or another click got here first.
    if (this.#peer !== peer || this.state.camera) {
      cam.getTracks().forEach((t) => t.stop());
      return true;
    }
    this.#set({ camera: cam });
    await peer.setVideo(cam.getVideoTracks()[0]!);
    return true;
  }

  /** Switch between the front and back camera of a phone. */
  async flipCamera() {
    const { camera: _, ...devices } = this.state.devices;
    this.#set({ selfie: !this.state.selfie, devices });
    await this.#reopenCamera();
  }

  /** `id` is empty for the system's default. */
  async chooseDevice(kind: DeviceKind, id: string) {
    const devices = { ...this.state.devices, [kind]: id || undefined };
    localStorage.setItem(SAVED, JSON.stringify(devices));
    this.#set({ devices });
    if (kind === 'camera') await this.#reopenCamera();
    if (kind === 'mic' && this.#mic) await this.#swapMic(this.#mic);
  }

  safetyCode() {
    return this.#peer?.safetyCode() ?? Promise.resolve(null);
  }

  // --- Server messages --------------------------------------------------------------

  #onMessage(msg: ServerMessage) {
    const { call } = this.state;
    switch (msg.t) {
      case 'hello':
        this.#onHello();
        return this.onEvent(msg);
      case 'message':
      case 'person':
      case 'chats':
        return this.onEvent(msg);
      case 'changed':
        return this.onChanged();
      case 'incoming':
        this.#ringing = { callId: msg.callId, peer: msg.from, video: msg.video, via: msg.via };
        // If we are dialling them this very moment, the server will join the two calls.
        if (call.phase === 'idle' || call.phase === 'over') this.#showRinging();
        return;
      case 'calling':
        if (call.phase === 'outgoing' && call.ref === msg.ref) {
          this.#setCall({ ...call, callId: msg.callId });
          play('ringback');
        } else {
          // Cancelled before the server had given us an id to cancel.
          this.#send({ t: 'hangup', callId: msg.callId });
        }
        return;
      case 'desk': {
        const ours = (call.phase === 'outgoing' && call.ref === msg.ref) || (call.phase === 'desk' && call.callId === msg.callId);
        if (!ours || !this.#mic) return this.#send({ t: 'hangup', callId: msg.callId });
        const { callId, ref, peer, step } = msg;
        const before = call.phase === 'desk' ? call : null;
        this.#set({ call: { phase: 'desk', callId, ref, peer, step, since: before?.since ?? Date.now() } });
        if (before?.step.id === step.id) return;
        this.#stopCamera();
        void this.#keepAwake();
        return void this.#speak(step.say, step.then, !!step.about);
      }
      case 'accepted': {
        if (call.phase === 'live' && call.callId === msg.callId) return this.#peer?.resync();
        const ours =
          (call.phase === 'outgoing' && (call.callId === msg.callId || call.ref === msg.ref)) ||
          (call.phase === 'desk' && (call.callId === msg.callId || call.ref === msg.ref)) ||
          (call.phase === 'answering' && call.callId === msg.callId);
        if (!ours || !this.#mic) return this.#send({ t: 'hangup', callId: msg.callId });
        this.#ringing = null;
        return this.#goLive(msg);
      }
      case 'peer-resumed':
        if (call.phase === 'live' && call.callId === msg.callId) this.#peer?.resync();
        return;
      case 'signal':
        if (call.phase === 'live' && call.callId === msg.callId) this.#peer?.receive(msg.data);
        return;
      case 'ended': {
        if (msg.callId && this.#ringing?.callId === msg.callId) this.#ringing = null;
        const ours =
          (call.phase === 'outgoing' && (msg.callId ? call.callId === msg.callId : call.ref === msg.ref)) ||
          ((call.phase === 'incoming' || call.phase === 'answering' || call.phase === 'desk' || call.phase === 'live') && call.callId === msg.callId);
        if (ours) this.#end(msg.reason);
        return;
      }
    }
  }

  /** Lets the server skip notifications for a device someone is looking at. */
  #sendVisible() {
    if (this.#socket.ready) this.#socket.send({ t: 'visible', visible: !document.hidden });
  }

  #onHello() {
    const { call } = this.state;
    // If it is still ringing, the server is about to tell us again.
    this.#ringing = null;
    if (call.phase === 'incoming') this.#setCall({ phase: 'idle' });

    const pending = this.#outbox.splice(0);
    if (call.phase === 'live' || call.phase === 'desk' || (call.phase === 'outgoing' && call.callId)) {
      this.#socket.send({ t: 'resume', callId: call.callId! });
    } else if (call.phase === 'answering' && this.#mic) {
      this.#socket.send({ t: 'accept', callId: call.callId });
    }
    for (const msg of pending) {
      // Hanging up only works from the socket that holds the call, so take it back first.
      if (msg.t === 'hangup') this.#socket.send({ t: 'resume', callId: msg.callId });
      this.#socket.send(msg);
    }
    this.#set({ online: true });
    this.#sendVisible();
  }

  #send(msg: ClientMessage) {
    if (this.#socket.ready) this.#socket.send(msg);
    else if (msg.t === 'signal' || msg.t === 'hangup' || msg.t === 'recorded') this.#outbox.push(msg);
  }

  // --- The secretary, and voice messages ---------------------------------------------

  async #speak(clips: DeskStep['say'], then: DeskStep['then'], ringing = false) {
    this.#stopTalking();
    const { signal } = this.#talk;
    await say(clips, signal);
    if (signal.aborted) return;
    if (then === 'end') return this.hangup();
    if (then === 'hold') return play(ringing ? 'ringback' : 'hold');
    if (then === 'record') {
      play('tone');
      await sleep(450, signal);
      return signal.aborted ? undefined : this.#record();
    }
    // Say what the keys do a few more times, in case it was missed.
    for (let i = 0; i < 2; i++) {
      await sleep(8000, signal);
      if (!signal.aborted) await say(clips.slice(-1), signal);
    }
  }

  #record() {
    try {
      this.#tape = new Tape(this.#mic!);
    } catch {
      return this.#end('no-media');
    }
    this.#set({ tape: { stage: 'recording', since: this.#tape.since, problem: '' } });
    const { signal } = this.#talk;
    void sleep(LONGEST_MESSAGE, signal).then(() => {
      if (!signal.aborted && this.state.tape?.stage === 'recording') void this.sendTape();
    });
  }

  #stopTalking() {
    this.#talk.abort();
    this.#talk = new AbortController();
    stopSound();
    this.#tape?.cancel();
    this.#tape = this.#recorded = null;
    if (this.state.tape) this.#set({ tape: null });
  }

  // --- Call lifecycle ------------------------------------------------------------------

  async #capture(video: boolean, stillWanted: () => boolean) {
    try {
      const audio = await microphone(this.state.devices);
      const cam = video ? await camera(this.state.devices, this.state.selfie).catch(() => null) : null;
      if (!stillWanted()) {
        audio.stop();
        cam?.getTracks().forEach((t) => t.stop());
        return false;
      }
      this.#useMic(audio);
      this.#set({ camera: cam });
      return true;
    } catch (err) {
      if (stillWanted()) this.#end(navigator.mediaDevices ? mediaProblem(err) : 'no-media');
      return false;
    }
  }

  #useMic(track: MediaStreamTrack) {
    this.#mic = track;
    track.enabled = !this.state.muted;
    // Unplugged mid-call: move to whatever microphone is left.
    track.onended = () => this.#swapMic(track);
  }

  async #swapMic(old: MediaStreamTrack) {
    const next = await microphone(this.state.devices).catch(() => null);
    if (!next) return;
    if (this.#mic !== old) return next.stop();
    old.onended = null;
    old.stop();
    this.#useMic(next);
    await this.#peer?.setAudio(next);
  }

  async #reopenCamera() {
    const peer = this.#peer;
    if (!this.state.camera || !peer) return;
    // Phones can't have both cameras open at once.
    this.#stopCamera();
    const cam = await camera(this.state.devices, this.state.selfie).catch(() => null);
    if (this.#peer !== peer || this.state.camera) return cam?.getTracks().forEach((t) => t.stop());
    this.#set({ camera: cam });
    await peer.setVideo(cam?.getVideoTracks()[0] ?? null);
  }

  #goLive(msg: Extract<ServerMessage, { t: 'accepted' }>) {
    this.#stopTalking();
    const { callId } = msg;
    const live = (patch: Partial<Extract<CallState, { phase: 'live' }>>) => {
      const { call } = this.state;
      if (call.phase === 'live' && call.callId === callId) this.#setCall({ ...call, ...patch });
    };
    const peer = new Peer({
      role: msg.role,
      ice: msg.ice,
      audio: this.#mic!,
      video: this.state.camera?.getVideoTracks()[0] ?? null,
      send: (data) => this.#send({ t: 'signal', callId, data }),
      onConnection: (connected) => {
        const { call } = this.state;
        live({ connected, since: (call.phase === 'live' && call.since) || (connected ? Date.now() : null) });
      },
      onRemoteVideo: (remoteVideo) => live({ remoteVideo }),
      onFailed: () => {
        this.#hangupQuietly();
        this.#end('failed');
      },
    });
    this.#peer = peer;
    this.#setCall({ phase: 'live', peer: msg.peer, callId, since: null, connected: false, remoteVideo: false, remote: peer.remote });
    this.#keepAwake();
  }

  #hangupQuietly() {
    const { call } = this.state;
    if ('callId' in call && call.callId) this.#send({ t: 'hangup', callId: call.callId });
    this.#release();
  }

  /** Let go of all media. */
  #release() {
    this.#stopTalking();
    this.#peer?.close();
    this.#peer = null;
    if (this.#mic) {
      this.#mic.onended = null;
      this.#mic.stop();
      this.#mic = null;
    }
    this.#stopCamera();
    void this.#wakeLock?.release().catch(() => {});
    this.#wakeLock = null;
    this.#set({ muted: false, selfie: true });
  }

  #end(reason: OverReason) {
    const { call } = this.state;
    if (call.phase === 'idle' || call.phase === 'over') return;
    this.#release();
    // Nothing worth reporting: someone else's ringing just stopped.
    if (call.phase === 'incoming') return this.#dismiss();
    this.#over({ phase: 'over', peer: call.peer, reason });
    if (call.phase === 'live' || call.phase === 'desk' || (call.phase === 'outgoing' && call.callId)) play('over');
  }

  #over(call: Extract<CallState, { phase: 'over' }>) {
    this.#setCall(call);
    const quick = call.reason === 'ended' || call.reason === 'cancelled' || call.reason === 'answered-elsewhere' || call.reason === 'sent';
    this.#overTimer = window.setTimeout(() => this.#dismiss(), quick ? 1200 : CAN_LEAVE_MESSAGE.includes(call.reason) ? 12_000 : 6000);
  }

  #dismiss() {
    if (this.#ringing) this.#showRinging();
    else this.#setCall({ phase: 'idle' });
  }

  #showRinging() {
    const { callId, peer, video, via } = this.#ringing!;
    this.#setCall({ phase: 'incoming', callId, peer, video, via });
    if (this.#answerNext === callId) {
      this.#answerNext = '';
      return void this.answer(video);
    }
    play('ring');
    if (!nativeApp && document.hidden && !this.pushOn && 'Notification' in window && Notification.permission === 'granted') {
      try {
        const note = new Notification(`${peer} is calling`, { tag: callId, icon: '/icon-192.png', requireInteraction: true });
        note.onclick = () => window.focus();
        const off = this.subscribe(() => {
          if (this.state.call.phase === 'incoming') return;
          note.close();
          off();
        });
      } catch {
        // Android Chrome only allows notifications from a service worker.
      }
    }
  }

  #stopCamera() {
    this.state.camera?.getTracks().forEach((t) => t.stop());
    this.#set({ camera: null });
  }

  /** Phones cut the microphone when the screen locks. */
  async #keepAwake() {
    if ((this.state.call.phase !== 'live' && this.state.call.phase !== 'desk') || document.hidden || !('wakeLock' in navigator)) return;
    const lock = await navigator.wakeLock.request('screen').catch(() => null);
    if (this.#mic) this.#wakeLock = lock;
    else void lock?.release();
  }

  #setCall(call: CallState) {
    clearTimeout(this.#overTimer);
    if (call.phase !== 'incoming' && call.phase !== 'outgoing') stopSound();
    this.#set({ call });
  }
  #set(patch: Partial<PhoneState>) {
    this.state = { ...this.state, ...patch };
    for (const fn of [...this.#listeners]) fn();
  }
}
