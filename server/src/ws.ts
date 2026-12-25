import type { FastifyBaseLogger } from 'fastify';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Conn, Hub } from './hub.ts';
import { Bucket } from './limiter.ts';
import type { Alert, AlertReply, ClientMessage, PushPayload } from './protocol.ts';
import type { Push } from './push.ts';
import type { Session, Store } from './store.ts';

const PING_EVERY = 20_000;
/** Rarer than in the browser: every one of these wakes a phone up. */
const ALERT_PING_EVERY = 60_000;
const MAX_MESSAGE = 64 * 1024;
const MAX_BUFFERED = 1024 * 1024;

type Options = {
  origin: string;
  cookieName: string;
  store: Store;
  hub: Hub;
  push: Push;
  log: FastifyBaseLogger;
  parseCookie: (header: string) => Record<string, string | undefined>;
  alertsFor: (domain: string, since: number) => PushPayload[];
  alertPingMs?: number;
};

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
    case 'key':
      return id(m.callId) && typeof m.key === 'string' && /^[0-9*#]$/.test(m.key) ? { t: 'key', callId: m.callId, key: m.key } : null;
    case 'recorded':
      return id(m.callId) && id(m.file) ? { t: 'recorded', callId: m.callId, file: m.file } : null;
    case 'visible':
      return { t: 'visible', visible: m.visible === true };
    case 'pong':
      return { t: 'pong' };
    default:
      return null;
  }
}

export function attachWebSocket(server: Server, { origin, cookieName, store, hub, push, log, parseCookie, alertsFor, alertPingMs = ALERT_PING_EVERY }: Options) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.on('error', () => socket.destroy());
    const { pathname, searchParams } = new URL(req.url ?? '/', 'ws://localhost');
    if (pathname !== '/ws' && pathname !== '/ws/alerts') return refuse('404 Not Found');
    // Browsers send cookies with cross-site WebSockets, so this check is what keeps other pages out.
    if (req.headers.origin && req.headers.origin !== origin) return refuse('403 Forbidden');
    const token = parseCookie(req.headers.cookie ?? '')[cookieName];
    const session = token ? store.getSession(token) : undefined;
    if (!session) return refuse('401 Unauthorized');
    wss.handleUpgrade(req, socket, head, (ws) => (pathname === '/ws' ? serve(ws, session) : serveAlerts(ws, session, Number(searchParams.get('since')) || 0)));
  });

  /** One-way, except for declining a call. Taking part in calls needs the real thing. */
  function serveAlerts(ws: WebSocket, session: Session, since: number) {
    const send = (alert: PushPayload | { type: 'hello' | 'ping' }) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ ...alert, now: Date.now() } satisfies Alert));
    };
    const close = (code: number, reason: string) => {
      ws.close(code, reason);
      setTimeout(() => ws.terminate(), 2000).unref();
    };
    ws.on('error', () => ws.terminate());
    const stop = push.listen({ session, send, close });
    if (!stop) return close(1013, 'too many connections');

    const replies = new Bucket(20, 1);
    let alive = true;
    const heartbeat = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      send({ type: 'ping' });
    }, alertPingMs);
    ws.on('close', () => {
      clearInterval(heartbeat);
      stop();
    });
    ws.on('message', (raw) => {
      alive = true;
      if (!replies.take()) return ws.close(1008, 'too many messages');
      try {
        const reply = JSON.parse(raw.toString()) as AlertReply;
        if (reply.type === 'decline' && typeof reply.callId === 'string') hub.decline(session.domain, reply.callId);
      } catch {
        ws.close(1008, 'bad message');
      }
    });
    send({ type: 'hello' });
    for (const alert of alertsFor(session.domain, since)) send(alert);
  }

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
