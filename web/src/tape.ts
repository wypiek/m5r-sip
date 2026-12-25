/** Longer than this and it sends itself. */
export const LONGEST_MESSAGE = 120_000;

/** What nearly everything can play first, then whatever this browser is able to record. */
const TYPES = ['audio/mp4;codecs=mp4a.40.2', 'audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'];

/** Records a voice message. */
export class Tape {
  readonly since = Date.now();
  #recorder: MediaRecorder;
  #parts: Blob[] = [];

  constructor(track: MediaStreamTrack) {
    const mimeType = TYPES.find((t) => MediaRecorder.isTypeSupported(t));
    this.#recorder = new MediaRecorder(new MediaStream([track]), { mimeType, audioBitsPerSecond: 48_000 });
    this.#recorder.ondataavailable = (e) => this.#parts.push(e.data);
    this.#recorder.start();
  }

  async stop() {
    const seconds = Math.max(1, Math.round((Date.now() - this.since) / 1000));
    if (this.#recorder.state !== 'inactive') {
      const stopped = new Promise((r) => { this.#recorder.onstop = r; });
      this.#recorder.stop();
      await stopped;
    }
    const type = this.#recorder.mimeType.split(';')[0]!;
    return { file: new File(this.#parts, `Voice message.${type.split('/')[1] === 'mp4' ? 'm4a' : type.split('/')[1]}`, { type }), seconds };
  }

  cancel() {
    if (this.#recorder.state !== 'inactive') this.#recorder.stop();
  }
}
