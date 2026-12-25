import type { ClientMessage, ServerMessage } from '../../server/src/protocol.ts';

type Handlers = {
  message(msg: ServerMessage): void;
  /** Lost the connection, or failed to get one. `signedOut` if the server said so. */
  down(signedOut: boolean): void;
};

const SILENCE_LIMIT = 45_000; // the server pings every 20 s

/** A WebSocket that puts itself back together. `ready` means the server said hello. */
export class Socket {
  ready = false;
  #handlers: Handlers;
  #ws: WebSocket | null = null;
  #attempt = 0;
  #retry = 0;
  #watchdog = 0;
  #running = false;

  constructor(handlers: Handlers) {
    this.#handlers = handlers;
  }

  start() {
    if (this.#running) return;
    this.#running = true;
    addEventListener('online', this.#wake);
    addEventListener('offline', this.#lost);
    document.addEventListener('visibilitychange', this.#wake);
    this.#open();
  }

  stop() {
    this.#running = false;
    removeEventListener('online', this.#wake);
    removeEventListener('offline', this.#lost);
    document.removeEventListener('visibilitychange', this.#wake);
    clearTimeout(this.#retry);
    this.#drop(1000);
  }

  send(msg: ClientMessage) {
    this.#ws?.send(JSON.stringify(msg));
  }

  /** Back online or back in view: don't sit out the rest of the backoff. */
  #wake = () => {
    if (this.#ws || document.visibilityState === 'hidden') return;
    this.#attempt = 0;
    this.#open();
  };

  #lost = () => {
    if (!this.#ws) return;
    this.#drop(4000);
    this.#later();
  };

  #open() {
    clearTimeout(this.#retry);
    const ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/ws');
    this.#ws = ws;
    this.#watch();
    ws.onmessage = (e) => {
      this.#watch();
      const msg = JSON.parse(e.data as string) as ServerMessage;
      if (msg.t === 'ping') return this.send({ t: 'pong' });
      if (msg.t === 'hello') {
        this.ready = true;
        this.#attempt = 0;
      }
      this.#handlers.message(msg);
    };
    ws.onclose = (e) => {
      this.#drop();
      this.#later(e.code === 4001);
    };
  }

  /** Let go of the current socket without waiting for it to finish closing. */
  #drop(code?: number) {
    clearTimeout(this.#watchdog);
    const ws = this.#ws;
    this.#ws = null;
    this.ready = false;
    if (!ws) return;
    ws.onmessage = ws.onclose = null;
    if (code) ws.close(code);
  }

  #later(signedOut = false) {
    if (!this.#running) return;
    const delay = Math.min(10_000, 400 * 2 ** this.#attempt++) * (0.7 + Math.random() * 0.6);
    this.#retry = window.setTimeout(() => this.#open(), delay);
    this.#handlers.down(signedOut);
  }

  #watch() {
    clearTimeout(this.#watchdog);
    this.#watchdog = window.setTimeout(this.#lost, SILENCE_LIMIT);
  }
}
