import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { WebSocket } from 'ws';
import type { Alert, AlertReply } from '../src/protocol.ts';
import { startServer, type Device } from './helpers.ts';

let s: Awaited<ReturnType<typeof startServer>>;
before(async () => { s = await startServer({ ringMs: 400, alertPingMs: 150 }); });
after(() => s.stop());

/** The Android app's background connection. */
class App {
  ws: WebSocket;
  got: Alert[] = [];
  pings = 0;
  now = 0;
  answersPings = true;
  constructor(device: Device, since = 0) {
    this.ws = new WebSocket(`${device.base.replace('http', 'ws')}/ws/alerts?since=${since}`, { headers: { cookie: device.cookie } });
    this.ws.on('error', () => {});
    this.ws.on('message', (raw) => {
      const alert = JSON.parse(raw.toString()) as Alert;
      if ('now' in alert) this.now = alert.now;
      if (alert.type === 'hello') return;
      if (alert.type !== 'ping') return void this.got.push(alert);
      this.pings++;
      if (this.answersPings) this.send({ type: 'pong' });
    });
  }
  static async open(device: Device, since = 0) {
    const app = new App(device, since);
    await once(app.ws, 'message');
    return app;
  }
  send(reply: AlertReply) {
    this.ws.send(JSON.stringify(reply));
  }
  async until(count: number) {
    for (let i = 0; i < 200 && this.got.length < count; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(this.got.length, count, JSON.stringify(this.got));
    return this.got;
  }
}
const say = (d: Device, domain: string, body: string) => d.api('POST', '/api/messages', { to: { domain }, body, files: [], nonce: randomBytes(8).toString('hex') });

test('the app rings while M5R is closed, and can decline from the notification', async () => {
  const [a, b] = [await (await s.signedIn('a1.test')).connect(), await s.signedIn('b1.test')];
  await b.api('PUT', '/api/contacts/a1.test', { name: 'Anna' });
  const app = await App.open(b);
  a.dial('b1.test', 'r', true);
  const { callId } = await a.next('calling');
  assert.deepEqual(await app.until(1), [{ type: 'call', callId, from: 'a1.test', name: 'Anna', video: true }]);
  app.send({ type: 'decline', callId });
  assert.equal((await a.next('ended')).reason, 'declined');
  assert.deepEqual((await app.until(2))[1], { type: 'call-over', callId, from: 'a1.test', name: 'Anna', missed: false });
  assert.equal((await b.me()).history[0]!.outcome, 'declined');
});

test('nobody else can decline the call', async () => {
  const [a, b, c] = [await (await s.signedIn('a2.test')).connect(), await s.signedIn('b2.test'), await s.signedIn('c2.test')];
  await App.open(b);
  const other = await App.open(c);
  a.dial('b2.test');
  const { callId } = await a.next('calling');
  other.send({ type: 'decline', callId });
  assert.equal((await a.next('ended')).reason, 'no-answer');
});

test('it rings with M5R on screen too, but leaves messages to the page', async () => {
  const [a, b] = [await s.signedIn('a3.test'), await s.signedIn('b3.test')];
  const app = await App.open(b);
  const page = await b.connect();
  page.send({ t: 'visible', visible: true });
  await new Promise((r) => setTimeout(r, 50));
  await say(a, 'b3.test', 'one');
  (await a.connect()).dial('b3.test');
  assert.deepEqual((await app.until(2)).map((x) => x.type), ['call', 'call-over']);
});

test('after being offline it hears what it missed, once', async () => {
  const [a, b] = [await s.signedIn('a4.test'), await s.signedIn('b4.test')];
  const app = await App.open(b);
  await say(a, 'b4.test', 'seen');
  await app.until(1);
  await new Promise((r) => setTimeout(r, 200)); // for a ping with a later time
  const since = app.now;
  app.ws.terminate();
  await once(app.ws, 'close');
  await new Promise((r) => setTimeout(r, 30));

  const caller = await a.connect();
  caller.dial('b4.test');
  assert.equal((await caller.next('ended')).reason, 'unavailable');
  await say(a, 'b4.test', 'two');
  await say(a, 'b4.test', 'three');
  const back = await App.open(b, since);
  const [call, message] = await back.until(2) as any[];
  assert.ok(call.type === 'call-over' && call.missed && call.from === 'a4.test');
  assert.deepEqual([message.type, message.body], ['message', 'three']);
  const { now } = back;
  back.ws.close();
  const again = await App.open(b, now + 1);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(again.got, []);
});

test('coming back mid-ring still rings', async () => {
  const [a, b] = [await (await s.signedIn('a5.test')).connect(), await s.signedIn('b5.test')];
  await App.open(b);
  a.dial('b5.test');
  const { callId } = await a.next('calling');
  const late = await App.open(b);
  assert.deepEqual((await late.until(1))[0], { type: 'call', callId, from: 'a5.test', name: '', video: false });
});

test('a silent connection is dropped, and signing out closes it', async () => {
  const b = await s.signedIn('b6.test');
  const dead = await App.open(b);
  dead.answersPings = false;
  await once(dead.ws, 'close');
  assert.equal(dead.pings, 1);

  const app = await App.open(b);
  const closed = once(app.ws, 'close');
  await b.api('DELETE', '/api/devices/current');
  assert.equal((await closed)[0], 4001);
  const refused = new App(b);
  const [, res] = await once(refused.ws, 'unexpected-response');
  assert.equal(res.statusCode, 401);
});
