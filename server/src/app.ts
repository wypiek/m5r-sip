import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { dailyBackup } from './backup.ts';
import { Chats } from './chats.ts';
import type { Config } from './config.ts';
import { Database } from './db.ts';
import { DnsVerifier } from './dns.ts';
import { normalizeDomain, recordName, recordValue } from './domain.ts';
import { UserError } from './errors.ts';
import { Files } from './files.ts';
import { Hub, type HubOptions, type Pager } from './hub.ts';
import { Limiter } from './limiter.ts';
import { registerPages } from './pages.ts';
import type { Chat, ChatEvent, Claim, ClaimCheck, DnsRecord, Info, Me, Message, PushPayload } from './protocol.ts';
import { Push, type PushOptions } from './push.ts';
import { adminRoutes, isInviteOnly } from './routes/admin.ts';
import { chatRoutes } from './routes/chats.ts';
import { peopleRoutes } from './routes/people.ts';
import { Secretary, type SecretaryOptions } from './secretary.ts';
import { RELEASE_AFTER, SESSION_TTL, type Session, Store } from './store.ts';
import { iceServers } from './turn.ts';
import { attachWebSocket } from './ws.ts';

export type AppOptions = Pick<HubOptions, 'ringMs' | 'graceMs'> & Pick<SecretaryOptions, 'staffRingMs' | 'holdMs'> & { logger?: boolean; allowPush?: PushOptions['allow']; alertPingMs?: number };

const RECHECK_EVERY = 12 * 3600_000;

const dnsRecord = (domain: string, token: string): DnsRecord => ({ type: 'TXT', name: recordName(domain), value: recordValue(token) });

/** "Firefox on Windows", so people can tell their devices apart. */
function deviceLabel(ua = '') {
  const find = (table: [RegExp, string][], fallback: string) => table.find(([re]) => re.test(ua))?.[1] ?? fallback;
  const browser = find([[/M5R-/, 'M5R app'], [/Edg\//, 'Edge'], [/OPR\//, 'Opera'], [/Firefox\/|FxiOS/, 'Firefox'], [/Chrome\/|CriOS/, 'Chrome'], [/Safari\//, 'Safari']], 'Browser');
  const os = find([[/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Android/, 'Android'], [/Windows/, 'Windows'], [/Mac OS X/, 'Mac'], [/CrOS/, 'ChromeOS'], [/Linux/, 'Linux']], 'unknown device');
  return `${browser} on ${os}`;
}

const EVENT_TEXT: Partial<Record<ChatEvent, string>> = { created: 'added you to this group', added: 'added you to this group' };

/** What a message looks like in a notification. */
function preview({ event, body, files }: Message) {
  if (event) return EVENT_TEXT[event] ?? '';
  if (body) return body.length > 200 ? `${body.slice(0, 200)}…` : body;
  const seconds = files[0]!.seconds;
  if (seconds) return `Voice message (${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')})`;
  return files.length === 1 ? `Sent ${files[0]!.name}` : `Sent ${files.length} files`;
}

export async function buildApp(cfg: Config, opts: AppOptions = {}) {
  const db = new Database(join(cfg.dataDir, 'm5r.db'));
  const store = new Store(db);
  const files = new Files(db, join(cfg.dataDir, 'files'), cfg.fileMaxMb, cfg.fileQuotaMb);
  const verifier = new DnsVerifier(cfg.dnsServers);
  const push = new Push({
    db, store, origin: cfg.publicOrigin, allow: opts.allowPush,
    onError: (err) => app.log.warn(err, 'push failed'),
  });
  const RING_TTL = Math.ceil((opts.ringMs ?? 45_000) / 1000);
  const topic = (callId: string) => callId.replaceAll('-', '');
  /** What `me` calls them. A name they picked themselves always comes with the domain, because it could be anyone's. */
  const nameFor = (me: string, domain: string) => {
    const saved = store.contactName(me, domain);
    const own = saved ? '' : store.people(me, [domain])[0]?.name;
    return saved || (own ? `${own} (${domain})` : '');
  };
  const callerName = (me: string, from: string, via: string | null) => (via ? `Support: ${nameFor(me, from) || from}` : nameFor(me, from));
  const callAlert = ({ id, from, to, video, via }: Parameters<Pager['ring']>[0]): PushPayload =>
    ({ type: 'call', callId: id, from, name: callerName(to, from, via), video });
  const messageAlert = (domain: string, message: Message, chat: Pick<Chat, 'kind' | 'name'>): PushPayload => {
    const sender = nameFor(domain, message.sender) || message.sender;
    const text = chat.kind === 'group'
      ? { title: chat.name, body: `${sender}${message.event ? ' ' : ': '}${preview(message)}` }
      : { title: sender, body: preview(message) };
    return { type: 'message', chatId: message.chatId, ...text };
  };
  /** What an app should still hear about after being offline since then. */
  const missedAlerts = (domain: string, since: number) => {
    const alerts: PushPayload[] = store.history(domain)
      .filter((h) => h.direction === 'in' && h.outcome === 'missed' && h.startedAt + h.duration * 1000 > since)
      .map((h) => ({ type: 'call-over', callId: `missed-${h.id}`, from: h.peer, name: nameFor(domain, h.peer), missed: true }));
    for (const chat of chats.list(domain)) {
      if (chat.unread && !chat.muted && chat.last && !chat.last.deleted && chat.last.sender !== domain && chat.last.sentAt > since) {
        alerts.push(messageAlert(domain, chat.last, chat));
      }
    }
    return alerts;
  };
  const hub = new Hub({
    store, ice: (id) => iceServers(cfg, id), ringMs: opts.ringMs, graceMs: opts.graceMs,
    pager: {
      canReach: (domain) => push.canReach(domain),
      isListening: (domain) => push.isListening(domain),
      ring: (call) =>
        push.send(call.to, callAlert(call), { ttl: RING_TTL, topic: topic(call.id), skip: hub.watching(call.to) }),
      stop: ({ id, from, to, via }, missed) =>
        push.send(to, { type: 'call-over', callId: id, from, name: callerName(to, from, via), missed }, { ttl: missed ? 24 * 3600 : RING_TTL, topic: topic(id), skip: hub.watching(to) }),
      kick: (domain, sessionId) => push.kick(domain, sessionId),
      shutdown: () => push.shutdown(),
    },
  });
  const chats = new Chats({
    db, store, support: cfg.supportDomain,
    tell: (domain, msg) => hub.tell(domain, msg),
    notify: (domain, message, chat) =>
      push.send(domain, messageAlert(domain, message, chat), { ttl: 7 * 24 * 3600, skip: hub.watching(domain) }),
  });
  store.reserve(cfg.supportDomain, 'M5R support');
  const secretary = cfg.supportDomain ? new Secretary({
    domain: cfg.supportDomain, adminDomains: cfg.adminDomains, store, hub, files,
    post: (to, body, attached) => chats.post(cfg.supportDomain!, to, body, attached),
    onError: (err) => app.log.error(err, 'could not deliver a voice message'),
    staffRingMs: opts.staffRingMs, holdMs: opts.holdMs,
  }) : null;
  hub.operator = secretary;
  const writes = new Limiter(40, 2);

  const secure = cfg.publicOrigin.startsWith('https:');
  const cookieName = secure ? '__Host-m5r' : 'm5r';
  // The only thing in front of us is Caddy, so trust exactly one hop.
  const app = Fastify({ logger: opts.logger ?? false, trustProxy: (_addr: string, hop: number) => hop === 0, bodyLimit: 16 * 1024 });

  await app.register(cookie);
  await app.register(rateLimit, { max: 600, timeWindow: '1 minute' });

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const status = err.statusCode ?? 500;
    if (status >= 500) req.log.error(err);
    return reply.code(status).send({ error: status >= 500 ? 'M5R had a problem. Try again in a moment.' : err.message });
  });

  const wsOrigin = cfg.publicOrigin.replace(/^http/, 'ws');
  app.addHook('onRequest', async (req, reply) => {
    reply.headers({
      'content-security-policy': `default-src 'self'; connect-src 'self' ${wsOrigin}; img-src 'self' data: blob:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
      'permissions-policy': 'camera=(self), microphone=(self), speaker-selection=(self)',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    });
    if (req.url.startsWith('/api/')) reply.header('cache-control', 'no-store');
    // Sibling subdomains count as "same site", so SameSite cookies alone don't stop CSRF.
    const { origin } = req.headers;
    if (origin && origin !== cfg.publicOrigin && req.method !== 'GET' && req.method !== 'HEAD') {
      return reply.code(403).send({ error: 'Wrong origin' });
    }
  });

  const signIn = (reply: FastifyReply, token: string) =>
    reply.setCookie(cookieName, token, { path: '/', httpOnly: true, secure, sameSite: 'strict', maxAge: SESSION_TTL / 1000 });
  const signOut = (reply: FastifyReply) => reply.clearCookie(cookieName, { path: '/', httpOnly: true, secure, sameSite: 'strict' });

  const sessions = new WeakMap<FastifyRequest, Session>();
  const session = (req: FastifyRequest) => sessions.get(req)!;
  const authed = async (req: FastifyRequest, reply: FastifyReply) => {
    const token = req.cookies[cookieName];
    const found = token ? store.getSession(token) : undefined;
    if (!found) return reply.code(401).send({ error: 'Not signed in' });
    sessions.set(req, found);
  };
  const tight = { rateLimit: { max: 20, timeWindow: '10 minutes' } };

  app.get('/healthz', { config: { rateLimit: false } }, async () => ({ ok: true }));

  app.get('/api/info', async (): Promise<Info> => ({ inviteOnly: isInviteOnly(store), pushKey: push.publicKey, maxFileBytes: files.maxBytes }));

  // --- Signing in ---------------------------------------------------------------

  /** Coming back to a domain that is already here never takes an invite. */
  const needsInvite = (domain: string) => isInviteOnly(store) && !store.getAccount(domain) && !cfg.adminDomains.includes(domain);
  const refuseBanned = (domain: string) => {
    if (domain === cfg.supportDomain) throw new UserError(`${domain} belongs to this server.`, 403);
    if (store.isBanned(domain)) throw new UserError(`${domain} can't be used on this server.`, 403);
  };

  app.post<{ Body: { domain?: unknown; invite?: unknown } | null }>('/api/claims', { config: tight }, async (req, reply): Promise<Claim | undefined> => {
    const domain = normalizeDomain(req.body?.domain);
    if (!domain) return reply.code(400).send({ error: 'That is not a domain. Try something like alice.com or call.alice.com.' });
    refuseBanned(domain);
    const typed = req.body?.invite;
    const invite = typeof typed === 'string' ? store.findInvite(typed) : null;
    if (needsInvite(domain) && !invite) {
      throw new UserError(typed ? 'That invite is wrong or was already used.' : 'You need an invite to join.', 403);
    }
    const { token, ...claim } = store.createClaim(domain, invite);
    return { ...claim, domain, record: dnsRecord(domain, token), taken: !!store.getAccount(domain) };
  });

  app.post<{ Params: { id: string }; Body: { secret?: unknown } | null }>('/api/claims/:id/check', async (req, reply): Promise<ClaimCheck | undefined> => {
    const secret = req.body?.secret;
    const claim = typeof secret === 'string' ? store.getClaim(req.params.id, secret) : undefined;
    if (!claim) return reply.code(404).send({ error: 'This request expired. Start again to get a new record.' });

    const status = await verifier.check(claim.domain, claim.token);
    if (status !== 'present') return { status: status === 'absent' ? 'pending' : 'dns-error' };

    refuseBanned(claim.domain);
    // Before the swap, so an ongoing call is not written into the new account's history.
    hub.kick(claim.domain);
    const done = store.completeClaim(req.params.id, deviceLabel(req.headers['user-agent']), needsInvite(claim.domain));
    if (!done) return reply.code(409).send({ error: 'This request was already used.' });
    signIn(reply, done.token);
    return { status: 'verified', domain: done.domain };
  });

  app.post<{ Body: { code?: unknown } | null }>('/api/link', { config: tight }, async (req, reply) => {
    const code = req.body?.code;
    const linked = typeof code === 'string' && code.length < 40 ? store.redeemLinkCode(code, deviceLabel(req.headers['user-agent'])) : null;
    if (!linked) return reply.code(400).send({ error: 'That code is wrong or has expired.' });
    signIn(reply, linked.token);
    hub.notifyChanged(linked.domain);
    return { domain: linked.domain };
  });

  // --- Everything below needs a session ---------------------------------------------

  await app.register(async (api) => {
    api.addHook('preHandler', authed);

    api.get('/api/me', async (req, reply): Promise<Me> => {
      const { domain, id } = session(req);
      const account = store.getAccount(domain)!;
      signIn(reply, req.cookies[cookieName]!); // slide the cookie's expiry along with the session's
      return {
        domain,
        name: account.name,
        photo: store.person(domain).photo,
        support: cfg.supportDomain,
        admin: cfg.adminDomains.includes(domain),
        push: push.isOn(id),
        callPolicy: account.callPolicy,
        record: dnsRecord(domain, account.dnsToken),
        releaseAt: account.missingSince === null ? null : account.missingSince + RELEASE_AFTER,
        devices: store.devices(domain, id),
        contacts: store.contacts(domain),
        blocks: store.blocks(domain),
        history: store.history(domain),
      };
    });

    api.patch<{ Body: { callPolicy?: unknown } | null }>('/api/me', async (req, reply) => {
      const policy = req.body?.callPolicy;
      if (policy !== 'anyone' && policy !== 'contacts') return reply.code(400).send({ error: 'Unknown setting' });
      store.setCallPolicy(session(req).domain, policy);
      hub.notifyChanged(session(req).domain);
      return reply.code(204).send();
    });

    api.delete('/api/me', async (req, reply) => {
      const { domain } = session(req);
      hub.kick(domain);
      store.deleteAccount(domain);
      return signOut(reply).code(204).send();
    });

    api.put<{ Body: { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null }>('/api/push', async (req, reply) => {
      const { endpoint, keys } = req.body ?? {};
      push.subscribe(session(req).id, { endpoint, p256dh: keys?.p256dh, auth: keys?.auth });
      return reply.code(204).send();
    });
    api.delete('/api/push', async (req, reply) => {
      push.unsubscribe(session(req).id);
      return reply.code(204).send();
    });

    const me = (req: FastifyRequest) => session(req).domain;
    chatRoutes(api, { chats, files, me, writes });
    await api.register(async (scope) => adminRoutes(scope, { store, hub, secretary, adminDomains: cfg.adminDomains, me }));

    peopleRoutes(api, { store, hub, me });

    api.post('/api/link-codes', async (req) => store.createLinkCode(session(req).domain));

    api.delete<{ Params: { id: string } }>('/api/devices/:id', async (req, reply) => {
      const { domain, id } = session(req);
      const target = req.params.id === 'current' ? id : req.params.id;
      if (store.deleteSession(domain, target)) hub.kick(domain, target);
      if (target === id) signOut(reply);
      hub.notifyChanged(domain);
      return reply.code(204).send();
    });

    api.delete('/api/history', async (req, reply) => {
      store.clearHistory(session(req).domain);
      hub.notifyChanged(session(req).domain);
      return reply.code(204).send();
    });

    type ByDomain = { Params: { domain: string } };
    /** Shared shape of the contact and block routes: check the domain, change it, tell other devices. */
    const people = (change: (owner: string, domain: string, req: FastifyRequest) => boolean | void) =>
      async (req: FastifyRequest<ByDomain>, reply: FastifyReply) => {
        const { domain: owner } = session(req);
        const domain = normalizeDomain(req.params.domain);
        if (!domain) return reply.code(400).send({ error: 'That is not a domain.' });
        if (domain === owner) return reply.code(400).send({ error: 'That is your own domain.' });
        if (change(owner, domain, req) === false) return reply.code(400).send({ error: 'That list is full.' });
        hub.notifyChanged(owner);
        return reply.code(204).send();
      };

    api.put<ByDomain>('/api/contacts/:domain', people((owner, domain, req) => {
      const { name } = (req.body ?? {}) as { name?: unknown };
      return store.putContact(owner, domain, typeof name === 'string' ? name.trim().slice(0, 80) : '');
    }));
    api.delete<ByDomain>('/api/contacts/:domain', people((owner, domain) => store.deleteContact(owner, domain)));
    api.put<ByDomain>('/api/blocks/:domain', people((owner, domain) => store.putBlock(owner, domain)));
    api.delete<ByDomain>('/api/blocks/:domain', people((owner, domain) => store.deleteBlock(owner, domain)));
  });

  // --- Web client ---------------------------------------------------------------------

  registerPages(app, cfg.webRoot, cfg.publicOrigin);
  if (existsSync(cfg.webRoot)) {
    await app.register(fastifyStatic, {
      root: cfg.webRoot,
      cacheControl: false,
      index: false,
      setHeaders: (res, path) => {
        // Vite puts a content hash in everything under assets/.
        res.header('cache-control', path.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
  }

  attachWebSocket(app.server, { origin: cfg.publicOrigin, cookieName, store, hub, push, log: app.log, parseCookie: (h) => app.parseCookie(h),
    /** The first things an app hears when it (re)connects. */
    alertsFor: (domain, since) => {
      const ringing = hub.ringingAt(domain);
      return [...(since ? missedAlerts(domain, since) : []), ...(ringing ? [callAlert(ringing)] : [])];
    },
    alertPingMs: opts.alertPingMs,
  });

  // --- Background work --------------------------------------------------------------------

  /** Make sure people still control the domains they signed up with. */
  const recheckDomains = async (now = Date.now()) => {
    for (const { domain, dnsToken } of store.accountsToRecheck(now - RECHECK_EVERY, 200)) {
      if (store.recordCheck(domain, dnsToken, await verifier.check(domain, dnsToken), now)) {
        app.log.info({ domain }, 'released: DNS record gone');
        hub.kick(domain);
      } else hub.notifyChanged(domain);
    }
  };
  const housekeep = async () => {
    store.prune();
    hub.prune();
    writes.prune();
    await files.prune();
    await dailyBackup(db, join(cfg.dataDir, 'backups'));
    await recheckDomains();
  };
  let busy = false;
  const housekeeping = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await housekeep();
    } catch (err) {
      app.log.error(err, 'housekeeping failed');
    } finally {
      busy = false;
    }
  }, 10 * 60_000);
  housekeeping.unref();

  app.addHook('preClose', async () => {
    clearInterval(housekeeping);
    hub.shutdown();
  });
  app.addHook('onClose', async () => db.close());

  return { app, db, store, hub, files, secretary, recheckDomains, housekeep };
}
