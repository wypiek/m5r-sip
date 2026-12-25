import { randomUUID } from 'node:crypto';
import { normalizeDomain } from './domain.ts';
import { Limiter } from './limiter.ts';
import type { ClientMessage, EndReason, HistoryEntry, IceServer, ServerMessage } from './protocol.ts';
import type { Session, Store } from './store.ts';

/** One open socket. The hub never sees the WebSocket itself, only this. */
export type Conn = {
  readonly session: Session;
  /** Someone is looking at this device right now. */
  visible: boolean;
  send(msg: ServerMessage): void;
  close(code: number, reason: string): void;
};

type Party = {
  domain: string;
  sessionId: string;
  /** null while its socket is down and we wait for a `resume`. */
  conn: Conn | null;
  graceTimer?: NodeJS.Timeout;
  /** Signals that arrived while it was away. */
  queue: ServerMessage[];
};

type Call = {
  id: string;
  ref: string;
  video: boolean;
  startedAt: number;
  answeredAt: number | null;
  caller: Party;
  callee: string;
  /** The device that picked up. null while ringing. */
  answerer: Party | null;
  ringTimer?: NodeJS.Timeout;
};

/** Reaches devices that have no socket open, through push notifications. */
export type Pager = {
  canReach(domain: string): boolean;
  ring(call: { id: string; from: string; to: string; video: boolean }): void;
  /** Stopped ringing. `missed` unless it was answered or declined. */
  stop(call: { id: string; from: string; to: string }, missed: boolean): void;
  /** This device, or every device, was signed out. */
  kick(domain: string, sessionId?: string): void;
  shutdown(): void;
};

export type HubOptions = {
  store: Store;
  ice: (callId: string) => IceServer[];
  pager?: Pager;
  ringMs?: number;
  /** How long a party may be gone before the call is dropped. */
  graceMs?: number;
};

const MAX_CONNS_PER_DOMAIN = 20;
const MAX_QUEUE = 200;

/**
 * Who is online, and every call in progress.
 *
 * A domain takes part in at most one call at a time, across all its devices.
 * All state transitions happen here, synchronously, so clients cannot disagree
 * about what a call is doing.
 */
export class Hub {
  #store: Store;
  #ice: HubOptions['ice'];
  #ringMs: number;
  #graceMs: number;
  #conns = new Map<string, Set<Conn>>();
  #calls = new Map<string, Call>();
  /** Domain → the call it is in, ringing included. */
  #busy = new Map<string, Call>();
  #dialLimit = new Limiter(15, 0.2);
  #pager: Pager | undefined;

  constructor(opts: HubOptions) {
    this.#store = opts.store;
    this.#ice = opts.ice;
    this.#pager = opts.pager;
    this.#ringMs = opts.ringMs ?? 45_000;
    this.#graceMs = opts.graceMs ?? 20_000;
  }

  // --- Connections -------------------------------------------------------------

  connect(conn: Conn) {
    const { domain } = conn.session;
    let set = this.#conns.get(domain);
    if (!set) this.#conns.set(domain, (set = new Set()));
    if (set.size >= MAX_CONNS_PER_DOMAIN) return conn.close(1013, 'too many connections');
    set.add(conn);
    conn.send({ t: 'hello', domain });
    // A device that comes online mid-ring should ring too.
    const call = this.#busy.get(domain);
    if (call && !call.answerer && call.callee === domain) conn.send(this.#incoming(call));
  }

  /** `clean` means the client closed on purpose (tab closed), so no point waiting for it. */
  disconnect(conn: Conn, clean: boolean) {
    const { domain } = conn.session;
    const set = this.#conns.get(domain);
    if (!set?.delete(conn)) return;
    if (!set.size) this.#conns.delete(domain);

    const call = this.#busy.get(domain);
    if (!call) return;
    const party = this.#partyOf(call, conn);
    if (party) {
      party.conn = null;
      if (clean) return this.#finish(call, call.answerer ? 'ended' : 'cancelled', party);
      party.graceTimer = setTimeout(() => this.#finish(call, 'lost', party), this.#graceMs);
    } else if (!call.answerer && call.callee === domain && !set.size && clean && !this.#pager?.canReach(domain)) {
      // The last ringing device went away.
      this.#finish(call, 'no-answer', null);
    }
  }

  /** Close sockets after a sign-out, takeover or release. */
  kick(domain: string, sessionId?: string) {
    this.#pager?.kick(domain, sessionId);
    for (const conn of [...(this.#conns.get(domain) ?? [])]) {
      if (sessionId && conn.session.id !== sessionId) continue;
      this.disconnect(conn, true);
      conn.close(4001, 'signed out');
    }
    // A signed-out device that is mid-reconnect must not keep its call alive.
    const call = this.#busy.get(domain);
    if (!call) return;
    for (const party of [call.caller, call.answerer]) {
      if (party?.domain === domain && (!sessionId || party.sessionId === sessionId)) return this.#finish(call, 'ended', party);
    }
  }

  /** Send to every open device of a domain. */
  tell(domain: string, msg: ServerMessage) {
    for (const conn of this.#conns.get(domain) ?? []) conn.send(msg);
  }

  notifyChanged(domain: string) {
    this.tell(domain, { t: 'changed' });
  }

  /** Sessions with someone looking at them, which don't need a push notification. */
  watching(domain: string) {
    return new Set([...(this.#conns.get(domain) ?? [])].filter((c) => c.visible).map((c) => c.session.id));
  }

  shutdown() {
    for (const call of [...this.#calls.values()]) this.#finish(call, 'lost', null);
    for (const set of this.#conns.values()) for (const conn of set) conn.close(1012, 'restarting');
    this.#pager?.shutdown();
  }

  /** The call ringing at this domain right now, if any. */
  ringingAt(domain: string) {
    const call = this.#busy.get(domain);
    return call && !call.answerer && call.callee === domain ? { id: call.id, from: call.caller.domain, to: domain, video: call.video } : null;
  }

  /** Say no without having a socket that takes part in calls. */
  decline(domain: string, callId: string) {
    const call = this.#calls.get(callId);
    if (call && !call.answerer && call.callee === domain) this.#finish(call, 'declined', null);
  }

  /** Drop idle rate-limit buckets. */
  prune() {
    this.#dialLimit.prune();
  }

  // --- Messages ------------------------------------------------------------------

  handle(conn: Conn, msg: ClientMessage) {
    switch (msg.t) {
      case 'call': return this.#dial(conn, msg.ref, msg.to, msg.video);
      case 'accept': return this.#accept(conn, msg.callId);
      case 'hangup': return this.#hangup(conn, msg.callId);
      case 'signal': return this.#signal(conn, msg.callId, msg.data);
      case 'resume': return this.#resume(conn, msg.callId);
      case 'visible': conn.visible = msg.visible; return;
      case 'pong': return;
    }
  }

  #dial(conn: Conn, ref: string, rawTo: string, video: boolean) {
    const from = conn.session.domain;
    const refuse = (reason: EndReason) => conn.send({ t: 'ended', callId: null, ref, reason });

    const to = normalizeDomain(rawTo);
    if (!to || to === from) return refuse('invalid');

    if (!this.#dialLimit.take(from)) return refuse('rate-limited');

    const current = this.#busy.get(from);
    if (current) {
      // They are ringing us right now: both people dialled at once, so just connect them.
      if (!current.answerer && current.callee === from && current.caller.domain === to) return this.#answer(current, conn, ref);
      return refuse('already-in-call');
    }

    const target = this.#store.getAccount(to);
    if (!target) return refuse('not-found');

    const startedAt = Date.now();
    const log = (owner: string, peer: string, direction: 'in' | 'out', outcome: HistoryEntry['outcome']) => {
      this.#store.addHistory(owner, { peer, direction, outcome, video, startedAt, duration: 0 });
      this.notifyChanged(owner);
    };

    // Blocked, screened and offline all look the same to the caller.
    const blocked = this.#store.isBlocked(to, from);
    const screened = target.callPolicy === 'contacts' && !this.#store.isContact(to, from);
    if (blocked || screened || !(this.#conns.has(to) || this.#pager?.canReach(to))) {
      log(from, to, 'out', 'unavailable');
      if (!blocked) log(to, from, 'in', 'missed');
      return refuse('unavailable');
    }
    if (this.#busy.has(to)) {
      log(from, to, 'out', 'busy');
      log(to, from, 'in', 'missed');
      return refuse('busy');
    }

    const call: Call = {
      id: randomUUID(),
      ref,
      video,
      startedAt,
      answeredAt: null,
      caller: { domain: from, sessionId: conn.session.id, conn, queue: [] },
      callee: to,
      answerer: null,
    };
    call.ringTimer = setTimeout(() => this.#finish(call, 'no-answer', null), this.#ringMs);
    this.#calls.set(call.id, call);
    this.#busy.set(from, call);
    this.#busy.set(to, call);
    conn.send({ t: 'calling', ref, callId: call.id });
    this.tell(to, this.#incoming(call));
    this.#pager?.ring({ id: call.id, from, to, video });
  }

  #accept(conn: Conn, callId: string) {
    const call = this.#calls.get(callId);
    if (!call || call.callee !== conn.session.domain) return conn.send({ t: 'ended', callId, ref: null, reason: 'lost' });
    if (!call.answerer) return this.#answer(call, conn, null);
    // Our earlier "accepted" may have been lost along with the socket.
    if (call.answerer.sessionId === conn.session.id && !call.answerer.conn) return this.#resume(conn, callId);
    if (call.answerer.conn !== conn) conn.send({ t: 'ended', callId, ref: null, reason: 'answered-elsewhere' });
  }

  #answer(call: Call, conn: Conn, ref: string | null) {
    clearTimeout(call.ringTimer);
    call.answeredAt = Date.now();
    call.answerer = { domain: call.callee, sessionId: conn.session.id, conn, queue: [] };
    for (const device of this.#conns.get(call.callee) ?? []) {
      if (device !== conn) device.send({ t: 'ended', callId: call.id, ref: null, reason: 'answered-elsewhere' });
    }
    this.#pager?.stop({ id: call.id, from: call.caller.domain, to: call.callee }, false);
    // The answerer first: it must be ready before the caller's offer arrives.
    conn.send(this.#accepted(call, call.answerer, ref));
    // If the caller's socket is down, its `resume` will deliver this instead.
    call.caller.conn?.send(this.#accepted(call, call.caller, call.ref));
  }

  #hangup(conn: Conn, callId: string) {
    const call = this.#calls.get(callId);
    if (!call) return;
    const party = this.#partyOf(call, conn);
    if (party) this.#finish(call, call.answerer ? 'ended' : 'cancelled', party);
    else if (!call.answerer && call.callee === conn.session.domain) this.#finish(call, 'declined', null, conn);
  }

  #signal(conn: Conn, callId: string, data: unknown) {
    const call = this.#calls.get(callId);
    if (!call?.answerer) return;
    const from = this.#partyOf(call, conn);
    if (!from) return;
    const to = from === call.caller ? call.answerer : call.caller;
    const msg: ServerMessage = { t: 'signal', callId, data };
    if (to.conn) to.conn.send(msg);
    else if (to.queue.length < MAX_QUEUE) to.queue.push(msg);
  }

  #resume(conn: Conn, callId: string) {
    const call = this.#calls.get(callId);
    const party = [call?.caller, call?.answerer].find((p) => p?.domain === conn.session.domain && p.sessionId === conn.session.id);
    if (!call || !party) return conn.send({ t: 'ended', callId, ref: null, reason: 'lost' });
    if (party.conn === conn) return;

    clearTimeout(party.graceTimer);
    party.conn = conn; // The old socket may still look open to us; the new one wins.
    if (!call.answerer) return conn.send({ t: 'calling', ref: call.ref, callId });
    conn.send(this.#accepted(call, party, party === call.caller ? call.ref : null));
    for (const msg of party.queue.splice(0)) conn.send(msg);
    const other = party === call.caller ? call.answerer : call.caller;
    other.conn?.send({ t: 'peer-resumed', callId });
  }

  // --- Helpers ---------------------------------------------------------------------

  #incoming(call: Call): ServerMessage {
    return { t: 'incoming', callId: call.id, from: call.caller.domain, video: call.video };
  }

  #accepted(call: Call, party: Party, ref: string | null): ServerMessage {
    const isCaller = party === call.caller;
    return {
      t: 'accepted',
      callId: call.id,
      ref,
      peer: isCaller ? call.callee : call.caller.domain,
      role: isCaller ? 'caller' : 'callee',
      ice: this.#ice(call.id),
    };
  }

  #partyOf(call: Call, conn: Conn): Party | null {
    if (call.caller.conn === conn) return call.caller;
    if (call.answerer?.conn === conn) return call.answerer;
    return null;
  }

  /**
   * End a call, tell everyone, and write both histories.
   * `by` is the party that caused it, which already knows; `decliner` likewise.
   */
  #finish(call: Call, reason: EndReason, by: Party | null, decliner?: Conn) {
    if (!this.#calls.delete(call.id)) return;
    clearTimeout(call.ringTimer);
    clearTimeout(call.caller.graceTimer);
    clearTimeout(call.answerer?.graceTimer);
    this.#busy.delete(call.caller.domain);
    this.#busy.delete(call.callee);

    const ended = (r: EndReason): ServerMessage => ({ t: 'ended', callId: call.id, ref: null, reason: r });
    if (by !== call.caller) call.caller.conn?.send(ended(reason));
    if (call.answerer) {
      if (by !== call.answerer) call.answerer.conn?.send(ended(reason));
    } else {
      for (const device of this.#conns.get(call.callee) ?? []) {
        if (device !== decliner) device.send(ended(reason === 'declined' ? 'answered-elsewhere' : 'cancelled'));
      }
    }

    if (!call.answerer) this.#pager?.stop({ id: call.id, from: call.caller.domain, to: call.callee }, reason !== 'declined');

    const base = {
      video: call.video,
      startedAt: call.startedAt,
      duration: call.answeredAt ? Math.round((Date.now() - call.answeredAt) / 1000) : 0,
    };
    let out: HistoryEntry['outcome'] = 'cancelled';
    let into: HistoryEntry['outcome'] = 'missed';
    if (call.answerer) out = into = 'answered';
    else if (reason === 'declined') out = into = 'declined';
    else if (reason === 'no-answer') out = 'no-answer';
    this.#store.addHistory(call.caller.domain, { ...base, peer: call.callee, direction: 'out', outcome: out });
    this.#store.addHistory(call.callee, { ...base, peer: call.caller.domain, direction: 'in', outcome: into });
    this.notifyChanged(call.caller.domain);
    this.notifyChanged(call.callee);
  }
}
