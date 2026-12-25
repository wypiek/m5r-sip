import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, test } from 'node:test';
import { startServer } from './helpers.ts';

const RING = 400;
const GRACE = 300;
let s: Awaited<ReturnType<typeof startServer>>;
before(async () => { s = await startServer({ ringMs: RING, graceMs: GRACE }); });
after(() => s.stop());

let n = 0;
async function pair() {
  n++;
  const [da, db] = await Promise.all([s.signedIn(`a${n}.test`), s.signedIn(`b${n}.test`)]);
  const [a, b] = await Promise.all([da.connect(), db.connect()]);
  return { da, db, a, b, A: `a${n}.test`, B: `b${n}.test` };
}
async function talking(video = false) {
  const p = await pair();
  p.a.dial(p.B, 'r', video);
  const { callId } = await p.a.next('calling');
  await p.b.next('incoming');
  p.b.send({ t: 'accept', callId });
  await p.b.next('accepted');
  await p.a.next('accepted');
  return { ...p, callId };
}
const outcomes = async (d: { me(): Promise<{ history: { outcome: string; direction: string }[] }> }) =>
  (await d.me()).history.map((h) => `${h.direction} ${h.outcome}`);

test('ring, answer, exchange signals, hang up', async () => {
  const { da, db, a, b, A, B } = await pair();
  a.dial(B.toUpperCase(), 'ref1', true);
  const calling = await a.next('calling');
  assert.equal(calling.ref, 'ref1');
  assert.deepEqual(await b.next('incoming'), { t: 'incoming', callId: calling.callId, from: A, video: true, via: null });
  const { callId } = calling;

  // Nothing may leak to the other side before it answers.
  a.send({ t: 'signal', callId, data: { early: 1 } });
  await b.quiet();

  b.send({ t: 'accept', callId });
  const [atB, atA] = [await b.next('accepted'), await a.next('accepted')];
  assert.deepEqual([atB.role, atB.peer, atA.role, atA.peer, atA.ref], ['callee', A, 'caller', B, 'ref1']);

  const ice = atA.ice[0]!;
  assert.equal(ice.credential, createHmac('sha1', 'x'.repeat(32)).update(ice.username!).digest('base64'));

  a.send({ t: 'signal', callId, data: { sdp: 'offer' } });
  assert.deepEqual((await b.next('signal')).data, { sdp: 'offer' });
  b.send({ t: 'signal', callId, data: { sdp: 'answer' } });
  assert.deepEqual((await a.next('signal')).data, { sdp: 'answer' });

  b.send({ t: 'hangup', callId });
  assert.equal((await a.next('ended')).reason, 'ended');
  await b.quiet();
  assert.deepEqual([await outcomes(da), await outcomes(db)], [['out answered'], ['in answered']]);
});

test('decline, cancel, and no answer', async () => {
  const { da, db, a, b, B } = await pair();
  a.dial(B);
  let { callId } = await a.next('calling');
  await b.next('incoming');
  b.send({ t: 'hangup', callId });
  assert.equal((await a.next('ended')).reason, 'declined');

  a.dial(B);
  ({ callId } = await a.next('calling'));
  await b.next('incoming');
  a.send({ t: 'hangup', callId });
  assert.equal((await b.next('ended')).reason, 'cancelled');

  a.dial(B);
  await a.next('calling');
  await b.next('incoming');
  assert.equal((await a.next('ended')).reason, 'no-answer');
  assert.equal((await b.next('ended')).reason, 'cancelled');

  assert.deepEqual(await outcomes(da), ['out no-answer', 'out cancelled', 'out declined']);
  assert.deepEqual(await outcomes(db), ['in missed', 'in missed', 'in declined']);
});

test('calls that cannot go through', async () => {
  const { da, db, a, b, A, B } = await pair();
  const reason = async (to: string) => { a.dial(to); return (await a.next('ended')).reason; };
  assert.equal(await reason('nobody.test'), 'not-found');
  assert.equal(await reason('not a domain'), 'invalid');
  assert.equal(await reason(A), 'invalid');

  await db.api('PATCH', '/api/me', { callPolicy: 'contacts' });
  assert.equal(await reason(B), 'unavailable');
  assert.deepEqual(await outcomes(db), ['in missed'], 'screened calls still show up');
  await db.api('PUT', `/api/contacts/${A}`, { name: '' });
  a.dial(B);
  a.send({ t: 'hangup', callId: (await a.next('calling')).callId });
  await b.next('incoming');
  await b.next('ended');

  await db.api('DELETE', '/api/history');
  await db.api('PUT', `/api/blocks/${A}`);
  assert.equal(await reason(B), 'unavailable');
  assert.deepEqual(await outcomes(db), [], 'blocked calls leave no trace');
  await db.api('DELETE', `/api/blocks/${A}`);

  b.ws.close(1000);
  await b.closed();
  assert.equal(await reason(B), 'unavailable');
  assert.deepEqual(await outcomes(db), ['in missed']);
  assert.equal((await outcomes(da))[0], 'out unavailable');
});

test('busy: one call per domain at a time', async () => {
  const { a, b, A, B, callId } = await talking();
  const third = await (await s.signedIn(`third${n}.test`)).connect();
  third.dial(A);
  assert.equal((await third.next('ended')).reason, 'busy');
  third.dial(B);
  assert.equal((await third.next('ended')).reason, 'busy');
  a.dial(`third${n}.test`);
  assert.equal((await a.next('ended')).reason, 'already-in-call');
  third.send({ t: 'hangup', callId });
  third.send({ t: 'signal', callId, data: {} });
  third.send({ t: 'accept', callId });
  assert.equal((await third.next('ended')).reason, 'lost');
  await Promise.all([a.quiet(), b.quiet()]);
});

test('both dial each other at once: they get connected', async () => {
  const { a, b, A, B } = await pair();
  a.dial(B, 'from-a');
  await a.next('calling');
  b.dial(A, 'from-b');
  await b.next('incoming');
  const [atB, atA] = [await b.next('accepted'), await a.next('accepted')];
  assert.deepEqual([atB.ref, atB.role, atA.ref, atA.role], ['from-b', 'callee', 'from-a', 'caller']);
});

test('every device rings; answering or declining on one stops the rest', async () => {
  const { db, a, b, B } = await pair();
  const second = s.device();
  await second.api('POST', '/api/link', { code: (await db.api('POST', '/api/link-codes')).body.code });
  const b2 = await second.connect();

  a.dial(B);
  const { callId } = await a.next('calling');
  await Promise.all([b.next('incoming'), b2.next('incoming')]);
  // A device that shows up mid-ring rings too.
  const b3 = await second.connect();
  await b3.next('incoming');
  b2.send({ t: 'accept', callId });
  await b2.next('accepted');
  assert.equal((await b.next('ended')).reason, 'answered-elsewhere');
  assert.equal((await b3.next('ended')).reason, 'answered-elsewhere');
  b.send({ t: 'accept', callId });
  assert.equal((await b.next('ended')).reason, 'answered-elsewhere');
  await a.next('accepted');
  a.send({ t: 'hangup', callId });
  await b2.next('ended');
  await b.quiet();

  a.dial(B);
  const again = await a.next('calling');
  await Promise.all([b.next('incoming'), b2.next('incoming'), b3.next('incoming')]);
  b.send({ t: 'hangup', callId: again.callId });
  assert.equal((await b2.next('ended')).reason, 'answered-elsewhere');
  assert.equal((await a.next('ended')).reason, 'declined');
});

test('a dropped socket can resume, and gets what it missed', async () => {
  const { da, a, b, callId } = await talking();
  a.drop();
  await a.closed();
  await new Promise((r) => setTimeout(r, 30));
  b.send({ t: 'signal', callId, data: { missed: 1 } });

  const a2 = await da.connect();
  a2.send({ t: 'resume', callId });
  assert.equal((await a2.next('accepted')).role, 'caller');
  assert.deepEqual((await a2.next('signal')).data, { missed: 1 });
  await b.next('peer-resumed');
  await b.quiet(GRACE + 50);
  a2.send({ t: 'signal', callId, data: { back: 1 } });
  assert.deepEqual((await b.next('signal')).data, { back: 1 });
});

test('resuming before the server noticed the old socket died', async () => {
  const { da, a, b, callId } = await talking();
  const a2 = await da.connect();
  a2.send({ t: 'resume', callId });
  await a2.next('accepted');
  await b.next('peer-resumed');
  a.drop();
  await b.quiet(GRACE + 50);
});

test('the caller can drop while ringing and still find the call answered', async () => {
  const { da, a, b, B } = await pair();
  a.dial(B);
  const { callId } = await a.next('calling');
  await b.next('incoming');
  a.drop();
  await a.closed();
  await new Promise((r) => setTimeout(r, 30));
  b.send({ t: 'accept', callId });
  await b.next('accepted');
  const a2 = await da.connect();
  a2.send({ t: 'resume', callId });
  assert.equal((await a2.next('accepted')).role, 'caller');
  await b.next('peer-resumed');
});

test('a socket that never returns ends the call', async () => {
  const { a, b } = await talking();
  a.drop();
  assert.equal((await b.next('ended')).reason, 'lost');
});

test('closing the tab ends the call straight away', async () => {
  const { a, b } = await talking();
  a.ws.close(1001);
  assert.equal((await b.next('ended', GRACE / 2)).reason, 'ended');
});

test('an outsider cannot resume a call', async () => {
  const { callId, a, b } = await talking();
  const eve = await (await s.signedIn(`eve${n}.test`)).connect();
  eve.send({ t: 'resume', callId });
  assert.equal((await eve.next('ended')).reason, 'lost');
  await Promise.all([a.quiet(), b.quiet()]);
});

test('signing out mid-call ends it', async () => {
  const { da, a, b } = await talking();
  await da.api('DELETE', '/api/devices/current');
  await a.closed();
  assert.equal((await b.next('ended')).reason, 'ended');
});

test('malformed messages close the socket and nothing else', async () => {
  const { a, b, da } = await pair();
  for (const bad of ['nope', '[]', 'null', '{"t":"call"}', '{"t":"signal","callId":"x","data":"str"}']) {
    const sock = await da.connect();
    sock.ws.send(bad);
    await sock.closed();
  }
  await Promise.all([a.quiet(), b.quiet()]);
});

test('redialling is rate limited', async () => {
  const { a } = await pair();
  const reasons: string[] = [];
  for (let i = 0; i < 16; i++) {
    a.dial('nobody.test');
    reasons.push((await a.next('ended')).reason);
  }
  assert.equal(reasons[14], 'not-found');
  assert.equal(reasons[15], 'rate-limited');
});
