import type { FastifyBaseLogger } from 'fastify';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Conn, Hub } from './hub.ts';
import { Bucket } from './limiter.ts';
import type { ClientMessage } from './protocol.ts';
import type { Session, Store } from './store.ts';

const PING_EVERY = 20_000;
const MAX_MESSAGE = 64 * 1024;
const MAX_BUFFERED = 1024 * 1024;

type Options = { origin: string; cookieName: string; store: Store; hub: Hub; log: FastifyBaseLogger; parseCookie: (header: string) => Record<string, string | undefined> };

export function parseMessage(raw: string): ClientMessage | null {
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof m !== 'object' || m === null) return null;
  const id = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 64;
  switch (m.t) {
    case 'call':
      return id(m.ref) && typeof m.to === 'string' ? { t: 'call', ref: m.ref, to: m.to, video: m.video === true } : null;
    case 'accept':
    case 'hangup':
    case 'resume':
      return id(m.callId) ? { t: m.t, callId: m.callId } : null;
    case 'signal':
      return id(m.callId) && typeof m.data === 'object' && m.data !== null ? { t: 'signal', callId: m.callId, data: m.data } : null;
    case 'visible':
      return { t: 'visible', visible: m.visible === true };
    case 'pong':
      return { t: 'pong' };
    default:
      return null;
  }
}

export function attachWebSocket(server: Server, { origin, cookieName, store, hub, log, parseCookie }: Options) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.on('error', () => socket.destroy());
    if (req.url !== '/ws') return refuse('404 Not Found');
    // Browsers send cookies with cross-site WebSockets, so this check is what keeps other pages out.
    if (req.headers.origin && req.headers.origin !== origin) return refuse('403 Forbidden');
    const token = parseCookie(req.headers.cookie ?? '')[cookieName];
    const session = token ? store.getSession(token) : undefined;
    if (!session) return refuse('401 Unauthorized');
    wss.handleUpgrade(req, socket, head, (ws) => serve(ws, session));
  });

  function serve(ws: WebSocket, session: Session) {
    const conn: Conn = {
      session,
      visible: false, // the client says so right after connecting
      send(msg) {
        if (ws.readyState !== ws.OPEN) return;
        if (ws.bufferedAmount > MAX_BUFFERED) return ws.terminate();
        ws.send(JSON.stringify(msg));
      },
      close: (code, reason) => {
        ws.close(code, reason);
        setTimeout(() => ws.terminate(), 2000).unref();
      },
    };

    const messages = new Bucket(400, 40);
    let alive = true;
    // Application-level, because browser code cannot see protocol pings and
    // needs this to notice a dead connection from its side too.
    const heartbeat = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      conn.send({ t: 'ping' });
    }, PING_EVERY);

    ws.on('message', (raw, binary) => {
      alive = true;
      if (!messages.take()) return ws.close(1008, 'too many messages');
      const msg = binary ? null : parseMessage(raw.toString());
      if (!msg) return ws.close(1008, 'bad message');
      try {
        hub.handle(conn, msg);
      } catch (err) {
        log.error(err, 'message handler failed');
      }
    });
    ws.on('close', (code) => {
      clearInterval(heartbeat);
      // 1000/1001: closed on purpose, e.g. the tab went away. Anything else may come back.
      hub.disconnect(conn, code === 1000 || code === 1001);
    });
    ws.on('error', () => ws.terminate());

    hub.connect(conn);
  }
}
