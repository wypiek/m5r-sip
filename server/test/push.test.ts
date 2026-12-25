import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import type { PushPayload } from '../src/protocol.ts';
import { startServer, type Device } from './helpers.ts';

const RING = 500;
let s: Awaited<ReturnType<typeof startServer>>;
const inboxes = new Map<string, (r: { headers: Record<string, unknown>; body: Buffer }) => number>();
const service = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  res.writeHead(inboxes.get(req.url!)?.({ headers: req.headers, body: Buffer.concat(chunks) }) ?? 404).end();
});
let serviceUrl = '';
before(async () => {
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  serviceUrl = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
  s = await startServer({ ringMs: RING, allowPush: (url) => url.origin === serviceUrl });
});
after(async () => { await s.stop(); service.close(); });

/** The browser's half of RFC 8291, to check that what we send can really be read. */
class Browser {
  #ecdh = createECDH('prime256v1');
  #auth = randomBytes(16);
  #path = `/${randomBytes(8).toString('hex')}`;
  got: { payload: PushPayload; ttl: string; topic: string }[] = [];
  status = 201;
  constructor() {
    this.#ecdh.generateKeys();
    inboxes.set(this.#path, ({ headers, body }) => {
      assert.match(String(headers.authorization), /^vapid t=.+, k=.+/);
      this.got.push({ payload: JSON.parse(this.#decrypt(body)), ttl: String(headers.ttl), topic: String(headers.topic ?? '') });
      return this.status;
    });
  }
  get subscription() {
    return { endpoint: serviceUrl + this.#path, keys: { p256dh: this.#ecdh.getPublicKey('base64url'), auth: this.#auth.toString('base64url') } };
  }
  async until(count: number) {
    for (let i = 0; i < 100 && this.got.length < count; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(this.got.length, count);
    return this.got.map((g) => g.payload);
  }
  #decrypt(raw: Buffer) {
    const salt = raw.subarray(0, 16);
    const keyLength = raw[20]!;
    const serverKey = raw.subarray(21, 21 + keyLength);
    const info = Buffer.concat([Buffer.from('WebPush: info\0'), this.#ecdh.getPublicKey(), serverKey]);
    const ikm = Buffer.from(hkdfSync('sha256', this.#ecdh.computeSecret(serverKey), this.#auth, info, 32));
    const key = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16));
    const iv = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12));
    const data = raw.subarray(21 + keyLength);
    const cipher = createDecipheriv('aes-128-gcm', key, iv);
    cipher.setAuthTag(data.subarray(-16));
    const plain = Buffer.concat([cipher.update(data.subarray(0, -16)), cipher.final()]);
    return plain.subarray(0, plain.lastIndexOf(2)).toString();
  }
}

async function subscribed(device: Device) {
  const browser = new Browser();
  assert.equal((await device.api('PUT', '/api/push', browser.subscription)).status, 204);
  assert.equal((await device.me()).push, true);
  return browser;
}
const say = (d: Device, domain: string, body: string) => d.api('POST', '/api/messages', { to: { domain }, body, files: [], nonce: randomBytes(8).toString('hex') });

test('a closed app rings, and can answer once it opens', async () => {
  const [a, b] = [await (await s.signedIn('a1.test')).connect(), await s.signedIn('b1.test')];
  const browser = await subscribed(b);
  a.dial('b1.test', 'r', true);
  const { callId } = await a.next('calling');
  assert.deepEqual(await browser.until(1), [{ type: 'call', callId, from: 'a1.test', name: '', video: true }]);
  const sock = await b.connect();
  await sock.next('incoming');
  sock.send({ t: 'accept', callId });
  await a.next('accepted');
  assert.deepEqual((await browser.until(2))[1], { type: 'call-over', callId, from: 'a1.test', name: '', missed: false });
  assert.equal(browser.got[0]!.topic, browser.got[1]!.topic, 'the second replaces the first if the device was offline');
});

test('nobody answers: the notification turns into a missed call', async () => {
  const [a, b] = [await (await s.signedIn('a2.test')).connect(), await s.signedIn('b2.test')];
  const browser = await subscribed(b);
  a.dial('b2.test');
  await a.next('calling');
  // Opening the app and closing it again does not hang up on the caller.
  const sock = await b.connect();
  await sock.next('incoming');
  sock.ws.close(1000);
  assert.equal((await a.next('ended')).reason, 'no-answer');
  const over = (await browser.until(2))[1]!;
  assert.ok(over.type === 'call-over' && over.missed);
});

test('messages notify devices nobody is looking at', async () => {
  const [a, b] = [await s.signedIn('a3.test'), await s.signedIn('b3.test')];
  const browser = await subscribed(b);
  await b.api('PUT', '/api/contacts/a3.test', { name: 'Anna' });
  const { chatId } = (await say(a, 'b3.test', 'one')).body;
  assert.deepEqual(await browser.until(1), [{ type: 'message', chatId, title: 'Anna', body: 'one' }]);

  const sock = await b.connect();
  sock.send({ t: 'visible', visible: true });
  await new Promise((r) => setTimeout(r, 50));
  await say(a, 'b3.test', 'two');
  sock.send({ t: 'visible', visible: false });
  await new Promise((r) => setTimeout(r, 50));
  await say(a, 'b3.test', 'three');
  await browser.until(2);
  assert.equal((browser.got[1]!.payload as { body: string }).body, 'three');

  await b.api('PUT', `/api/chats/${chatId}/muted`, { muted: true });
  await say(a, 'b3.test', 'four');
  await new Promise((r) => setTimeout(r, 80));
  await browser.until(2);

  const { id } = (await a.api('POST', '/api/chats', { name: 'Trip', members: ['b3.test'] })).body;
  await a.api('POST', '/api/messages', { to: { chatId: id }, body: 'x'.repeat(4000), files: [], nonce: 'long' });
  const [created, long] = (await browser.until(4)).slice(2) as { title: string; body: string }[];
  assert.deepEqual([created!.title, created!.body], ['Trip', 'Anna added you to this group']);
  assert.ok(long!.body.startsWith('Anna: xxx') && long!.body.length < 220);
});

test('dead subscriptions are dropped, and signing out stops notifications', async () => {
  const [a, b] = [await s.signedIn('a4.test'), await s.signedIn('b4.test')];
  const gone = await subscribed(b);
  gone.status = 410;
  await say(a, 'b4.test', 'x');
  await gone.until(1);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await b.me()).push, false);

  const browser = await subscribed(b);
  await b.api('DELETE', '/api/devices/current');
  await say(a, 'b4.test', 'y');
  await new Promise((r) => setTimeout(r, 80));
  await browser.until(0);
});

test('only real push services are accepted', async () => {
  const strict = await startServer();
  const d = await strict.signedIn('strict.test');
  const { keys } = new Browser().subscription;
  const put = async (endpoint: unknown, k: unknown = keys) => (await d.api('PUT', '/api/push', { endpoint, keys: k })).status;
  for (const bad of ['http://127.0.0.1/', 'https://169.254.169.254/', 'https://evil.test/fcm.googleapis.com', 'https://fcm.googleapis.com.evil.test/', 'https://fcm.googleapis.com:8443/', 'http://fcm.googleapis.com/', 5]) {
    assert.equal(await put(bad), 400, String(bad));
  }
  assert.equal(await put('https://fcm.googleapis.com/fcm/send/x', { p256dh: 'x', auth: 'y' }), 400);
  assert.equal(await put('https://fcm.googleapis.com/fcm/send/x'), 204);
  assert.equal(await put('https://web.push.apple.com/x'), 204);
  await strict.stop();
});
