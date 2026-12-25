import packet from 'dns-packet';
import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { buildApp, type AppOptions } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import type { Claim, ClientMessage, Me, ServerMessage } from '../src/protocol.ts';

export const ORIGIN = 'https://m5r.test';

/** A tiny DNS server that answers TXT queries from a map. */
export async function fakeDns(port = 0, host = '127.0.0.1') {
  const txt = new Map<string, string[]>();
  const state = { broken: false };
  const socket = createSocket('udp4');
  socket.on('message', (raw, from) => {
    const query = packet.decode(raw);
    const name = query.questions![0]!.name.toLowerCase();
    const records = txt.get(name);
    const rcode = state.broken ? 2 : records ? 0 : 3; // SERVFAIL, NOERROR, NXDOMAIN
    const reply = packet.encode({
      type: 'response',
      id: query.id,
      flags: packet.RECURSION_DESIRED | packet.RECURSION_AVAILABLE | rcode,
      questions: query.questions,
      answers: rcode ? [] : records!.map((data) => ({ type: 'TXT' as const, name, ttl: 1, data })),
    });
    socket.send(reply, from.port, from.address);
  });
  socket.bind(port, host);
  await once(socket, 'listening');
  return { address: `127.0.0.1:${socket.address().port}`, txt, state, close: () => socket.close() };
}

export async function startServer(opts: AppOptions = {}, dnsCount = 1, overrides: Partial<Config> = {}) {
  const dataDir = overrides.dataDir ?? mkdtempSync(join(tmpdir(), 'm5r-test-'));
  const dns = await Promise.all(Array.from({ length: dnsCount }, () => fakeDns()));
  const built = await buildApp(
    {
      port: 0, host: '127.0.0.1', publicOrigin: ORIGIN, dataDir, webRoot: '/nonexistent',
      dnsServers: dns.map((d) => d.address), turnUrls: ['turn:turn.test:3478'], turnSecret: 'x'.repeat(32),
      supportDomain: 'support.m5r.test', adminDomains: [], fileMaxMb: 1, fileQuotaMb: 2, ...overrides,
    },
    opts,
  );
  await built.app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = built.app.server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  let ip = 0;

  const server = {
    ...built,
    base,
    port,
    dataDir,
    dns: dns[0]!,
    allDns: dns,
    device: () => new Device(base, `10.0.0.${++ip}`),
    /** A device already signed in to `domain`. */
    async signedIn(domain: string) {
      const device = server.device();
      const claim = await device.claim(domain);
      dns[0]!.txt.set(claim.record.name, [claim.record.value]);
      assert.equal((await device.check(claim)).body.status, 'verified');
      return device;
    },
    async stop() {
      await built.app.close();
      for (const d of dns) d.close();
      if (!overrides.dataDir) rmSync(dataDir, { recursive: true });
    },
  };
  return server;
}

/** One browser: a cookie jar plus, optionally, a socket. */
export class Device {
  cookie = '';
  base: string;
  ip: string;
  constructor(base: string, ip: string) {
    this.base = base;
    this.ip = ip;
  }

  async api<T = any>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(this.base + path, {
      method,
      headers: {
        origin: ORIGIN, cookie: this.cookie, 'x-forwarded-for': this.ip,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) this.cookie = set.split(';')[0]!;
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as T, setCookie: set };
  }

  async claim(domain: string) {
    const res = await this.api<Claim>('POST', '/api/claims', { domain });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  }
  check(claim: Claim) {
    return this.api('POST', `/api/claims/${claim.id}/check`, { secret: claim.secret });
  }
  async me() {
    const res = await this.api<Me>('GET', '/api/me');
    assert.equal(res.status, 200);
    return res.body;
  }
  async upload(name: string, type: string, bytes: string | Buffer) {
    const res = await fetch(`${this.base}/api/files?${new URLSearchParams({ name, type })}`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie: this.cookie, 'content-type': 'application/octet-stream' },
      body: typeof bytes === 'string' ? bytes : new Uint8Array(bytes),
    });
    return { status: res.status, body: await res.json() as any };
  }
  async connect() {
    const sock = new Socket(this.base, this.cookie);
    await sock.next('hello');
    return sock;
  }
}

type Of<T extends ServerMessage['t']> = Extract<ServerMessage, { t: T }>;

export class Socket {
  ws: WebSocket;
  inbox: ServerMessage[] = [];
  #wake: (() => void) | null = null;

  constructor(base: string, cookie: string, origin = ORIGIN) {
    this.ws = new WebSocket(base.replace('http', 'ws') + '/ws', { headers: { cookie }, origin });
    this.ws.on('error', () => {});
    this.ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as ServerMessage;
      if (msg.t === 'ping') return this.send({ t: 'pong' });
      if (msg.t === 'changed' || msg.t === 'chats') return;
      this.inbox.push(msg);
      this.#wake?.();
    });
  }

  send(msg: ClientMessage) {
    this.ws.send(JSON.stringify(msg));
  }

  /** The next message, which must be of type `t`. */
  async next<T extends ServerMessage['t']>(t: T, ms = 2000): Promise<Of<T>> {
    if (!this.inbox.length) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for "${t}"`)), ms);
        this.#wake = () => { clearTimeout(timer); this.#wake = null; resolve(); };
      });
    }
    const msg = this.inbox.shift()!;
    assert.equal(msg.t, t, `expected ${t}, got ${JSON.stringify(msg)}`);
    return msg as Of<T>;
  }

  /** Assert nothing (else) arrives. */
  async quiet(ms = 80) {
    await new Promise((r) => setTimeout(r, ms));
    assert.deepEqual(this.inbox, []);
  }

  dial(to: string, ref = 'r', video = false) {
    this.send({ t: 'call', ref, to, video });
  }
  /** Simulate losing the network: no closing handshake. */
  drop() {
    this.ws.terminate();
  }
  async closed() {
    if (this.ws.readyState === this.ws.CLOSED) return;
    await once(this.ws, 'close');
  }
}
