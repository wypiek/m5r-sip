import type { IceServer } from '../../server/src/protocol.ts';

/** What the two browsers say to each other through the server. */
type Signal =
  | { description: RTCSessionDescriptionInit }
  | { candidate: RTCIceCandidateInit | null }
  | { media: { video: boolean } };

type Options = {
  role: 'caller' | 'callee';
  ice: IceServer[];
  audio: MediaStreamTrack;
  video: MediaStreamTrack | null;
  send(signal: Signal): void;
  onConnection(connected: boolean): void;
  onRemoteVideo(on: boolean): void;
  /** Could not connect, or could not get back after losing the connection. */
  onFailed(): void;
};

const CONNECT_LIMIT = 30_000;
const RESTART_AFTER = 3_000;

/**
 * The media half of a call.
 *
 * One audio and one video slot are set up from the start. Muting and switching
 * the camera only swap what is in them, so the sole reason to negotiate again
 * is restarting ICE after a network change. Collisions follow the "perfect
 * negotiation" pattern, with the callee as the polite side.
 */
export class Peer {
  readonly remote = new MediaStream();
  #pc: RTCPeerConnection;
  #o: Options;
  #video: MediaStreamTrack | null;
  #makingOffer = false;
  #ignoreOffer = false;
  #work: Promise<void> = Promise.resolve();
  #limit = 0;
  #restart = 0;
  #closed = false;

  constructor(o: Options) {
    this.#o = o;
    this.#video = o.video;
    const pc = (this.#pc = new RTCPeerConnection({ iceServers: o.ice, bundlePolicy: 'max-bundle' }));

    pc.ontrack = ({ track }) => this.remote.addTrack(track);
    pc.onicecandidate = ({ candidate }) => o.send({ candidate: candidate?.toJSON() ?? null });
    pc.onnegotiationneeded = async () => {
      try {
        this.#makingOffer = true;
        await pc.setLocalDescription();
        this.#sendDescription();
      } catch (err) {
        if (!this.#closed) console.error('offer failed', err);
      } finally {
        this.#makingOffer = false;
      }
    };
    pc.onconnectionstatechange = () => this.#onState();
    this.#startLimit();

    if (o.role === 'caller') {
      pc.addTransceiver(o.audio, { direction: 'sendrecv' });
      pc.addTransceiver(o.video ?? 'video', { direction: 'sendrecv' });
    }
    this.#sendMedia();
  }

  /** Signals are handled strictly one after another. */
  receive(data: unknown) {
    this.#work = this.#work.then(() => this.#handle(data as Signal)).catch((err) => {
      if (!this.#closed) console.error('signal failed', err);
    });
  }

  /** Either side's socket came back, and messages may have been lost: repeat what matters. */
  resync() {
    this.#sendMedia();
    if (this.#pc.signalingState === 'have-local-offer') this.#sendDescription();
    else if (this.#o.role === 'caller' && this.#pc.connectionState !== 'connected') this.#pc.restartIce();
  }

  async setAudio(track: MediaStreamTrack) {
    this.#o.audio = track;
    await this.#pc.getTransceivers()[0]?.sender.replaceTrack(track);
  }

  async setVideo(track: MediaStreamTrack | null) {
    this.#video = track;
    await this.#pc.getTransceivers()[1]?.sender.replaceTrack(track);
    this.#sendMedia();
  }

  /**
   * A number both people can read out to each other. It is made from the keys
   * protecting this call, so if anyone sat in between, the server included,
   * the two sides would see different numbers.
   */
  async safetyCode(): Promise<string | null> {
    const prints = [this.#pc.localDescription, this.#pc.remoteDescription].map((d) =>
      [...new Set(d?.sdp.match(/^a=fingerprint:.+$/gm)?.map((l) => l.trim().toLowerCase()))].sort().join());
    if (!prints[0] || !prints[1]) return null;
    const bytes = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', bytes.encode(prints.sort().join('|')), 'PBKDF2', false, ['deriveBits']);
    // Slow on purpose: a match can't be searched for while the phone is ringing.
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: bytes.encode('m5r safety code'), iterations: 200_000 }, key, 192);
    const words = new DataView(bits);
    return Array.from({ length: 6 }, (_, i) => String(words.getUint32(i * 4) % 100_000).padStart(5, '0')).join(' ');
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#limit);
    clearTimeout(this.#restart);
    this.#pc.close();
  }

  async #handle(signal: Signal) {
    const pc = this.#pc;
    if (this.#closed) return;
    if ('media' in signal) return this.#o.onRemoteVideo(signal.media.video === true);

    if ('description' in signal) {
      const { description } = signal;
      if (description.type === 'offer') {
        const collision = this.#makingOffer || pc.signalingState !== 'stable';
        this.#ignoreOffer = this.#o.role === 'caller' && collision;
        if (this.#ignoreOffer) return;
        await pc.setRemoteDescription(description);
        await this.#fillSlots();
        await pc.setLocalDescription();
        this.#sendDescription();
        if (collision) await this.#reattachVideo();
      } else if (pc.signalingState === 'have-local-offer') {
        await pc.setRemoteDescription(description);
      }
      return;
    }

    if ('candidate' in signal) {
      try {
        await pc.addIceCandidate(signal.candidate ?? undefined);
      } catch (err) {
        if (!this.#ignoreOffer) throw err;
      }
    }
  }

  /** The callee's slots are created by the first offer; put our own media in them. */
  async #fillSlots() {
    const [audio, video] = this.#pc.getTransceivers();
    for (const [slot, track] of [[audio, this.#o.audio], [video, this.#video]] as const) {
      if (!slot || slot.direction === 'sendrecv') continue;
      slot.direction = 'sendrecv';
      await slot.sender.replaceTrack(track);
    }
  }

  /**
   * Giving up our own offer for theirs cuts the camera off from the call in
   * some versions of Chromium (seen in 153): the track stays live, but no
   * picture is sent. Taking it out and putting it back gets it going again.
   */
  async #reattachVideo() {
    const sender = this.#pc.getTransceivers()[1]?.sender;
    if (!sender?.track) return;
    await sender.replaceTrack(null);
    await sender.replaceTrack(this.#video);
  }

  #onState() {
    const state = this.#pc.connectionState;
    clearTimeout(this.#restart);
    if (state === 'connected') {
      clearTimeout(this.#limit);
      this.#limit = 0;
      this.#o.onConnection(true);
    } else if (state === 'disconnected' || state === 'failed') {
      this.#startLimit();
      this.#o.onConnection(false);
      // "disconnected" often heals by itself within a moment.
      this.#restart = window.setTimeout(() => this.#pc.restartIce(), state === 'failed' ? 0 : RESTART_AFTER);
    }
  }

  #startLimit() {
    this.#limit ||= window.setTimeout(() => this.#o.onFailed(), CONNECT_LIMIT);
  }

  #sendDescription() {
    const description = this.#pc.localDescription;
    if (description) this.#o.send({ description: description.toJSON() });
  }

  #sendMedia() {
    this.#o.send({ media: { video: !!this.#video } });
  }
}
