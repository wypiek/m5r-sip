import type { ClientMessage, EndReason, ServerMessage } from '../../server/src/protocol.ts';
import { Peer } from './peer.ts';
import { Socket } from './socket.ts';
import { play, stopSound } from './sounds.ts';

export type OverReason = EndReason | 'offline' | 'mic-blocked' | 'mic-missing' | 'no-media' | 'failed';

export type CallState =
  | { phase: 'idle' }
  /** `callId` is null until the server confirms it is ringing. */
  | { phase: 'outgoing'; peer: string; video: boolean; ref: string; callId: string | null }
  | { phase: 'incoming'; peer: string; video: boolean; callId: string }
  /** Picked up; waiting for the microphone and the server. */
  | { phase: 'answering'; peer: string; video: boolean; callId: string }
  | { phase: 'live'; peer: string; callId: string; since: number | null; connected: boolean; remoteVideo: boolean; remote: MediaStream }
  | { phase: 'over'; peer: string; reason: OverReason };

export type PhoneState = {
  online: boolean;
  call: CallState;
  muted: boolean;
  /** Our own camera, while it is on. */
  camera: MediaStream | null;
};

type Ringing = { callId: string; peer: string; video: boolean };

function mediaProblem(err: unknown): OverReason {
  const name = err instanceof Error ? err.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'mic-blocked';
  return name === 'NotFoundError' ? 'mic-missing' : 'no-media';
}

const camera = () => navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' } });

/** Microphone, plus the camera if wanted and available. */
async function capture(video: boolean) {
  const audio = (await navigator.mediaDevices.getUserMedia({ audio: true })).getAudioTracks()[0]!;
  const cam = video ? await camera().catch(() => null) : null;
  return { audio, cam };
}

/** Everything about being on the phone, outside React. Subscribe with `useSyncExternalStore`. */
export class Phone {
  state: PhoneState = { online: false, call: { phase: 'idle' }, muted: false, camera: null };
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
  #overTimer = 0;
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
    document.addEventListener('visibilitychange', () => this.#keepAwake());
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

  /** Hang up, cancel or decline, whichever applies. */
  hangup() {
    const { call } = this.state;
    if (call.phase === 'idle') return;
    if (call.phase === 'over') return this.#dismiss();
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
    const cam = await camera().catch(() => null);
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

  // --- Server messages --------------------------------------------------------------

  #onMessage(msg: ServerMessage) {
    const { call } = this.state;
    switch (msg.t) {
      case 'hello':
        return this.#onHello();
      case 'changed':
        return this.onChanged();
      case 'incoming':
        this.#ringing = { callId: msg.callId, peer: msg.from, video: msg.video };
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
      case 'accepted': {
        if (call.phase === 'live' && call.callId === msg.callId) return this.#peer?.resync();
        const ours =
          (call.phase === 'outgoing' && (call.callId === msg.callId || call.ref === msg.ref)) ||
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
          ((call.phase === 'incoming' || call.phase === 'answering' || call.phase === 'live') && call.callId === msg.callId);
        if (ours) this.#end(msg.reason);
        return;
      }
    }
  }

  #onHello() {
    const { call } = this.state;
    // If it is still ringing, the server is about to tell us again.
    this.#ringing = null;
    if (call.phase === 'incoming') this.#setCall({ phase: 'idle' });

    const pending = this.#outbox.splice(0);
    if (call.phase === 'live' || (call.phase === 'outgoing' && call.callId)) {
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
  }

  #send(msg: ClientMessage) {
    if (this.#socket.ready) this.#socket.send(msg);
    else if (msg.t === 'signal' || msg.t === 'hangup') this.#outbox.push(msg);
  }

  // --- Call lifecycle ------------------------------------------------------------------

  async #capture(video: boolean, stillWanted: () => boolean) {
    try {
      const { audio, cam } = await capture(video);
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
    track.onended = async () => {
      const next = await capture(false).catch(() => null);
      if (!next) return;
      if (this.#mic !== track) return next.audio.stop();
      this.#useMic(next.audio);
      await this.#peer?.setAudio(next.audio);
    };
  }

  #goLive(msg: Extract<ServerMessage, { t: 'accepted' }>) {
    stopSound();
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
    stopSound();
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
    this.#set({ muted: false });
  }

  #end(reason: OverReason) {
    const { call } = this.state;
    if (call.phase === 'idle' || call.phase === 'over') return;
    this.#release();
    // Nothing worth reporting: someone else's ringing just stopped.
    if (call.phase === 'incoming') return this.#dismiss();
    this.#setCall({ phase: 'over', peer: call.peer, reason });
    if (call.phase === 'live') play('over');
    const quick = reason === 'ended' || reason === 'cancelled' || reason === 'answered-elsewhere';
    this.#overTimer = window.setTimeout(() => this.#dismiss(), quick ? 1200 : 6000);
  }

  #dismiss() {
    if (this.#ringing) this.#showRinging();
    else this.#setCall({ phase: 'idle' });
  }

  #showRinging() {
    const { callId, peer, video } = this.#ringing!;
    this.#setCall({ phase: 'incoming', callId, peer, video });
    play('ring');
    if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
      try {
        const note = new Notification(`${peer} is calling`, { tag: callId, icon: '/icon.svg', requireInteraction: true });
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
    if (this.state.call.phase !== 'live' || document.hidden || !('wakeLock' in navigator)) return;
    const lock = await navigator.wakeLock.request('screen').catch(() => null);
    if (this.#peer) this.#wakeLock = lock;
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
