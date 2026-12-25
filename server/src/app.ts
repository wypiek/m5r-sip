import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { existsSync } from 'node:fs';
import type { Config } from './config.ts';
import { DnsVerifier } from './dns.ts';
import { normalizeDomain, recordName, recordValue } from './domain.ts';
import { Hub, type HubOptions } from './hub.ts';
import type { Claim, ClaimCheck, DnsRecord, Me } from './protocol.ts';
import { RELEASE_AFTER, SESSION_TTL, type Session, Store } from './store.ts';
import { iceServers } from './turn.ts';
import { registerPages } from './pages.ts';
import { attachWebSocket } from './ws.ts';

export type AppOptions = Pick<HubOptions, 'ringMs' | 'graceMs'> & { logger?: boolean };

const RECHECK_EVERY = 12 * 3600_000;

const dnsRecord = (domain: string, token: string): DnsRecord => ({ type: 'TXT', name: recordName(domain), value: recordValue(token) });

/** "Firefox on Windows", so people can tell their devices apart. */
function deviceLabel(ua = '') {
  const find = (table: [RegExp, string][], fallback: string) => table.find(([re]) => re.test(ua))?.[1] ?? fallback;
  const browser = find([[/Edg\//, 'Edge'], [/OPR\//, 'Opera'], [/Firefox\/|FxiOS/, 'Firefox'], [/Chrome\/|CriOS/, 'Chrome'], [/Safari\//, 'Safari']], 'Browser');
  const os = find([[/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Android/, 'Android'], [/Windows/, 'Windows'], [/Mac OS X/, 'Mac'], [/CrOS/, 'ChromeOS'], [/Linux/, 'Linux']], 'unknown device');
  return `${browser} on ${os}`;
}

export async function buildApp(cfg: Config, opts: AppOptions = {}) {
  const store = new Store(cfg.dbPath);
  const verifier = new DnsVerifier(cfg.dnsServers);
  const hub = new Hub({ store, ice: (id) => iceServers(cfg, id), ringMs: opts.ringMs, graceMs: opts.graceMs });

  const secure = cfg.publicOrigin.startsWith('https:');
  const cookieName = secure ? '__Host-m5r' : 'm5r';
  // The only thing in front of us is Caddy, so trust exactly one hop.
  const app = Fastify({ logger: opts.logger ?? false, trustProxy: (_addr: string, hop: number) => hop === 0, bodyLimit: 16 * 1024 });

  await app.register(cookie);
  await app.register(rateLimit, { max: 300, timeWindow: '1 minute' });

  const wsOrigin = cfg.publicOrigin.replace(/^http/, 'ws');
  app.addHook('onRequest', async (req, reply) => {
    reply.headers({
      'content-security-policy': `default-src 'self'; connect-src 'self' ${wsOrigin}; img-src 'self' data:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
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

  // --- Signing in ---------------------------------------------------------------

  app.post<{ Body: { domain?: unknown } | null }>('/api/claims', { config: tight }, async (req, reply): Promise<Claim | undefined> => {
    const domain = normalizeDomain(req.body?.domain);
    if (!domain) return reply.code(400).send({ error: 'That is not a domain. Try something like alice.com or call.alice.com.' });
    const { token, ...claim } = store.createClaim(domain);
    return { ...claim, domain, record: dnsRecord(domain, token), taken: !!store.getAccount(domain) };
  });

  app.post<{ Params: { id: string }; Body: { secret?: unknown } | null }>('/api/claims/:id/check', async (req, reply): Promise<ClaimCheck | undefined> => {
    const secret = req.body?.secret;
    const claim = typeof secret === 'string' ? store.getClaim(req.params.id, secret) : undefined;
    if (!claim) return reply.code(404).send({ error: 'This request expired. Start again to get a new record.' });

    const status = await verifier.check(claim.domain, claim.token);
    if (status !== 'present') return { status: status === 'absent' ? 'pending' : 'dns-error' };

    // Before the swap, so an ongoing call is not written into the new account's history.
    hub.kick(claim.domain);
    const done = store.completeClaim(req.params.id, deviceLabel(req.headers['user-agent']));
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

  attachWebSocket(app.server, { origin: cfg.publicOrigin, cookieName, store, hub, log: app.log, parseCookie: (h) => app.parseCookie(h) });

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
  let rechecking = false;
  const housekeeping = setInterval(async () => {
    if (rechecking) return;
    rechecking = true;
    try {
      store.prune();
      hub.prune();
      await recheckDomains();
    } catch (err) {
      app.log.error(err, 'housekeeping failed');
    } finally {
      rechecking = false;
    }
  }, 10 * 60_000);
  housekeeping.unref();

  app.addHook('preClose', async () => {
    clearInterval(housekeeping);
    hub.shutdown();
  });
  app.addHook('onClose', async () => store.close());

  return { app, store, hub, recheckDomains };
}
