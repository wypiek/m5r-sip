import { generateRequestDetails, generateVAPIDKeys } from 'web-push';
import type { Database } from './db.ts';
import { UserError } from './errors.ts';
import type { PushPayload } from './protocol.ts';
import type { Store } from './store.ts';

/**
 * Subscriptions are web addresses chosen by the client that we then send
 * requests to, so only the browsers' own push services are allowed.
 */
const SERVICES = [/^fcm\.googleapis\.com$/, /\.push\.services\.mozilla\.com$/, /\.push\.apple\.com$/, /\.notify\.windows\.com$/];
const isPushService = (url: URL) => url.protocol === 'https:' && !url.port && SERVICES.some((re) => re.test(url.hostname));

type Subscription = { sessionId: string; endpoint: string; p256dh: string; auth: string };
type SendOptions = { ttl: number; topic?: string; skip?: Set<string> };

export type PushOptions = {
  db: Database;
  store: Store;
  /** Lets push services contact whoever runs this server. */
  origin: string;
  onError(err: unknown): void;
  /** For tests. */
  allow?: (url: URL) => boolean;
};

export class Push {
  readonly publicKey: string;
  #privateKey: string;
  #o: PushOptions;
  #subject: string;

  constructor(o: PushOptions) {
    this.#o = o;
    this.#subject = o.origin.startsWith('https:') ? o.origin : 'mailto:m5r@example.com';
    let keys = o.store.getSetting('vapid');
    if (!keys) o.store.setSetting('vapid', (keys = JSON.stringify(generateVAPIDKeys())));
    const { publicKey, privateKey } = JSON.parse(keys) as { publicKey: string; privateKey: string };
    this.publicKey = publicKey;
    this.#privateKey = privateKey;
  }

  subscribe(sessionId: string, sub: { endpoint: unknown; p256dh: unknown; auth: unknown }) {
    const { endpoint, p256dh, auth } = sub;
    const key = (v: unknown, bytes: number): v is string => typeof v === 'string' && /^[\w-]+=*$/.test(v) && Buffer.from(v, 'base64url').length === bytes;
    const url = typeof endpoint === 'string' && endpoint.length < 2000 && URL.canParse(endpoint) ? new URL(endpoint) : null;
    if (!url || !(this.#o.allow ?? isPushService)(url)) throw new UserError("This browser's push service is not supported.");
    if (!key(p256dh, 65) || !key(auth, 16)) throw new UserError('Bad push keys.');
    this.#o.db.tx(() => {
      this.#o.db.run('DELETE FROM push_subscriptions WHERE endpoint = ? OR session_id = ?', url.href, sessionId);
      this.#o.db.run('INSERT INTO push_subscriptions VALUES (?, ?, ?, ?)', sessionId, url.href, p256dh, auth);
    });
  }

  unsubscribe(sessionId: string) {
    this.#o.db.run('DELETE FROM push_subscriptions WHERE session_id = ?', sessionId);
  }

  isOn(sessionId: string) {
    return !!this.#o.db.get('SELECT 1 FROM push_subscriptions WHERE session_id = ?', sessionId);
  }

  canReach(domain: string) {
    return this.#subscriptions(domain).length > 0;
  }

  /** The payload is encrypted for the browser; the push service in between can't read it. */
  send(domain: string, payload: PushPayload, { ttl, topic, skip }: SendOptions) {
    for (const sub of this.#subscriptions(domain)) if (!skip?.has(sub.sessionId)) void this.#post(sub, payload, ttl, topic);
  }

  #subscriptions(domain: string) {
    return this.#o.db.all<Subscription>(
      `SELECT p.session_id AS sessionId, p.endpoint, p.p256dh, p.auth FROM push_subscriptions p
       JOIN sessions s ON s.id = p.session_id WHERE s.domain = ?`, domain,
    );
  }

  async #post({ endpoint, p256dh, auth }: Subscription, payload: PushPayload, ttl: number, topic?: string) {
    try {
      const req = generateRequestDetails({ endpoint, keys: { p256dh, auth } }, JSON.stringify(payload), {
        vapidDetails: { subject: this.#subject, publicKey: this.publicKey, privateKey: this.#privateKey },
        TTL: ttl,
        urgency: 'high',
        ...(topic ? { topic } : {}),
      });
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: req.headers as Record<string, string>,
        body: new Uint8Array(req.body as Buffer),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      await res.body?.cancel();
      // The browser unsubscribed, or was reset.
      if (res.status === 404 || res.status === 410) this.#o.db.run('DELETE FROM push_subscriptions WHERE endpoint = ?', endpoint);
      else if (!res.ok) this.#o.onError(new Error(`push service ${new URL(endpoint).host} answered ${res.status}`));
    } catch (err) {
      this.#o.onError(err);
    }
  }
}
