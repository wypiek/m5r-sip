import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import type { Chat } from '../src/protocol.ts';
import { startServer, type Device, type Socket } from './helpers.ts';

const SUPPORT = 'support.m5r.test';
let s: Awaited<ReturnType<typeof startServer>>;
let [alice, boss, helper]: Device[] = [];
let sockets: Socket[] = [];

before(async () => {
  s = await startServer({ staffRingMs: 300, holdMs: 700, graceMs: 200 }, 1, { adminDomains: ['boss.test'] });
  alice = await s.signedIn('alice.test');
  boss = await s.signedIn('boss.test');
  helper = await s.signedIn('helper.test');
});
after(() => s.stop());
beforeEach(async () => {
  for (const x of sockets.splice(0)) x.drop();
  await new Promise((r) => setTimeout(r, 300));
  s.db.run('DELETE FROM support_requests');
  s.db.run("DELETE FROM settings WHERE key = 'support'");
  s.db.run('DELETE FROM history');
});

const online = async (d: Device) => {
  const x = await d.connect();
  sockets.push(x);
  return x;
};
/** Call support, and hear the menu. */
const dialled = async (x: Socket) => {
  x.dial(SUPPORT, 'help');
  const { step, callId, peer, ref } = await x.next('desk');
  assert.deepEqual([peer, ref], [SUPPORT, 'help']);
  return { step, callId, press: (key: string) => x.send({ t: 'key', callId, key }) };
};
const chatWith = async (d: Device, peer: string) => (await d.api<Chat[]>('GET', '/api/chats')).body.find((c) => c.peer === peer);

test('callers get the menu, and can leave again', async () => {
  const a = await online(alice!);
  const { step, press } = await dialled(a);
  assert.deepEqual(step.say, ['welcome', 'options']);
  assert.deepEqual(step.keys.map((k) => k.key), ['1', '2', '3']);
  press('9');
  await a.quiet();
  press('3');
  assert.equal((await a.next('ended')).reason, 'ended');
  const [h] = (await alice!.me()).history;
  assert.deepEqual([h!.peer, h!.outcome, h!.direction], [SUPPORT, 'answered', 'out']);
});

test('nobody there: says sorry, and staff can see who called', async () => {
  const a = await online(alice!);
  const { press } = await dialled(a);
  press('1');
  assert.deepEqual((await a.next('desk')).step.say, ['unavailable', 'options']);
  press('3');
  await a.next('ended');
  assert.deepEqual(s.store.supportRequests().map((r) => [r.domain, r.kind]), [['alice.test', 'missed']]);
});

test('puts callers through to staff, without giving away who that is', async () => {
  const [a, b] = [await online(alice!), await online(boss!)];
  const { press, callId } = await dialled(a);
  press('1');
  assert.deepEqual((await a.next('desk')).step.then, 'hold');
  const ring = await b.next('incoming');
  assert.deepEqual([ring.from, ring.via, ring.callId], ['alice.test', SUPPORT, callId]);
  b.send({ t: 'accept', callId });
  assert.deepEqual([(await b.next('accepted')).peer, (await a.next('accepted')).peer], ['alice.test', SUPPORT]);
  a.send({ t: 'signal', callId, data: { hi: 1 } });
  assert.deepEqual((await b.next('signal')).data, { hi: 1 });
  press('1'); // Means nothing any more.
  b.send({ t: 'hangup', callId });
  await a.next('ended');
  await a.quiet();
  assert.equal((await alice!.me()).history[0]!.peer, SUPPORT);
  assert.deepEqual((await boss!.me()).history.map((h) => [h.peer, h.outcome]), [['alice.test', 'answered']]);
  assert.deepEqual(s.store.supportRequests(), []);
});

test('tries the next one, then holds, then says sorry', async () => {
  s.secretary!.addStaff('helper.test');
  const [a, b, h] = [await online(alice!), await online(boss!), await online(helper!)];
  const { press, callId } = await dialled(a);
  press('1');
  await a.next('desk');
  await new Promise((r) => setTimeout(r, 50));
  const [first, second] = b.inbox.length ? [b, h] : [h, b];
  await first.next('incoming');
  await second.quiet();
  first.send({ t: 'hangup', callId });
  await second.next('incoming');
  assert.equal((await second.next('ended')).reason, 'cancelled'); // Rang for too long.
  assert.deepEqual((await a.next('desk')).step.say, ['hold']);
  assert.deepEqual((await a.next('desk')).step.say, ['unavailable', 'options']);
  await first.quiet();
});

test('hanging up while it rings stops the ringing', async () => {
  const [a, b] = [await online(alice!), await online(boss!)];
  const { press, callId } = await dialled(a);
  press('1');
  await a.next('desk');
  await b.next('incoming');
  a.send({ t: 'hangup', callId });
  assert.equal((await b.next('ended')).reason, 'cancelled');
  assert.equal((await boss!.me()).history[0]!.outcome, 'missed');
  assert.equal(s.store.supportRequests()[0]!.kind, 'missed');
});

test('staff pick up someone on hold', async () => {
  const [a, b] = [await online(alice!), await online(boss!)];
  const staff = await dialled(b);
  assert.deepEqual(staff.step.say, ['staff-welcome', 'staff-options']);
  const caller = await dialled(a);
  caller.press('1');
  assert.deepEqual((await a.next('desk')).step.say, ['hold']); // The only one is in this menu.
  const update = (await b.next('desk')).step;
  assert.equal(update.keys[0]!.label, 'Callers on hold (1)');
  assert.deepEqual(update.say, []);
  staff.press('1');
  assert.equal((await b.next('desk')).step.about, 'alice.test');
  staff.press('1');
  const joined = await b.next('accepted');
  assert.deepEqual([joined.peer, joined.ref, joined.callId], ['alice.test', 'help', caller.callId]);
  assert.equal((await a.next('accepted')).peer, SUPPORT);
  a.send({ t: 'hangup', callId: caller.callId });
  await b.next('ended');
});

test('a caller who gives up disappears from the list', async () => {
  const [a, b] = [await online(alice!), await online(boss!)];
  const staff = await dialled(b);
  const caller = await dialled(a);
  caller.press('1');
  await a.next('desk');
  await b.next('desk');
  staff.press('1');
  await b.next('desk');
  a.send({ t: 'hangup', callId: caller.callId });
  assert.deepEqual((await b.next('desk')).step.say, ['gone', 'nobody-holding']);
});

test('staff call someone back, who sees the support domain', async () => {
  s.store.putSupportRequest('alice.test', 'missed');
  const [a, b] = [await online(alice!), await online(boss!)];
  const { press, callId, step } = await dialled(b);
  assert.equal(step.keys[1]!.label, 'Call someone back (1)');
  press('2');
  assert.equal((await b.next('desk')).step.about, 'alice.test');
  press('1');
  assert.deepEqual((await b.next('desk')).step.say, ['calling']);
  assert.deepEqual([(await a.next('incoming')).from], [SUPPORT]);
  a.send({ t: 'hangup', callId });
  assert.deepEqual((await b.next('desk')).step.say, ['not-reached', 'request']);
  press('1');
  await b.next('desk');
  const ring = await a.next('incoming');
  assert.equal(ring.via, null);
  a.send({ t: 'accept', callId });
  assert.deepEqual([(await a.next('accepted')).peer, (await b.next('accepted')).peer], [SUPPORT, 'alice.test']);
  assert.deepEqual(s.store.supportRequests(), []);
  b.send({ t: 'hangup', callId });
  await a.next('ended');
});

test('staff switch their calls and all of support off', async () => {
  const [a, b] = [await online(alice!), await online(boss!)];
  const staff = await dialled(b);
  staff.press('3');
  const seen: string[] = [];
  while (!seen.includes('calls-off')) seen.push(...(await b.next('desk')).step.say);
  assert.equal(s.secretary!.info().staff[0]!.on, false);
  staff.press('4');
  while (!seen.includes('closed')) seen.push(...(await b.next('desk')).step.say);
  b.send({ t: 'hangup', callId: staff.callId });
  const { press } = await dialled(a);
  press('1');
  assert.deepEqual((await a.next('desk')).step.say, ['unavailable', 'options']);
});

test('a voice message reaches one staff member who is there', async () => {
  s.secretary!.addStaff('helper.test');
  const [a] = [await online(alice!), await online(helper!)];
  const { press, callId } = await dialled(a);
  press('2');
  assert.equal((await a.next('desk')).step.then, 'record');
  const up = await alice!.api('POST', '/api/messages', { to: { domain: SUPPORT }, body: 'hi', files: [], nonce: 'n' });
  assert.equal(up.status, 403);
  const res = await fetch(`${s.base}/api/files?name=v.webm&type=audio/webm&seconds=7`, {
    method: 'POST', headers: { origin: 'https://m5r.test', cookie: alice!.cookie, 'content-type': 'application/octet-stream' }, body: 'soundsound',
  });
  const file = await res.json() as { id: string; seconds: number };
  assert.equal(file.seconds, 7);
  a.send({ t: 'recorded', callId, file: file.id });
  assert.equal((await a.next('desk')).step.then, 'end');
  await new Promise((r) => setTimeout(r, 100));
  const chat = (await chatWith(helper!, SUPPORT))!;
  assert.match(chat.last!.body, /^alice\.test left a voice message/);
  assert.equal(chat.unread, 1);
  assert.equal(await chatWith(boss!, SUPPORT), undefined);
  assert.equal(await chatWith(alice!, SUPPORT), undefined);
  assert.equal(s.store.supportRequests()[0]!.kind, 'voice');

  // It can be played, also in pieces.
  const { id } = chat.last!.files[0]!;
  const play = (range: string) => fetch(`${s.base}/api/files/${id}`, { headers: { cookie: helper!.cookie, range } });
  const part = await play('bytes=5-');
  assert.deepEqual([part.status, part.headers.get('content-range'), part.headers.get('content-type'), await part.text()], [206, 'bytes 5-9/10', 'audio/webm', 'sound']);
  assert.equal((await play('bytes=10-')).status, 416);
  assert.equal((await fetch(`${s.base}/api/files/${id}`, { headers: { cookie: alice!.cookie } })).status, 404);
});

test('a caller whose connection drops comes back to where they were', async () => {
  const a = await online(alice!);
  const { step, callId } = await dialled(a);
  a.drop();
  const again = await online(alice!);
  again.send({ t: 'resume', callId });
  assert.equal((await again.next('desk')).step.id, step.id);
  again.drop();
  await new Promise((r) => setTimeout(r, 350));
  const b = await online(alice!);
  b.send({ t: 'resume', callId });
  assert.equal((await b.next('ended')).reason, 'lost');
});

test('nobody can claim, ban or see the support domain as an account', async () => {
  assert.equal((await s.device().api('POST', '/api/claims', { domain: SUPPORT })).status, 403);
  assert.equal((await boss!.api('PUT', '/api/admin/bans/m5r.test')).status, 400);
  const { body } = await boss!.api('GET', '/api/admin');
  assert.ok(!body.accounts.some((x: { domain: string }) => x.domain === SUPPORT));
  assert.deepEqual(body.support, { domain: SUPPORT, open: true, staff: [{ domain: 'boss.test', admin: true, on: true }] });
  assert.equal((await boss!.api('PUT', '/api/admin/staff/nobody.test')).status, 404);
  assert.equal((await boss!.api('PUT', '/api/admin/staff/helper.test')).status, 204);
  assert.equal((await boss!.api('PATCH', '/api/admin', { supportOpen: false })).status, 204);
  assert.equal((await helper!.api('PUT', '/api/admin/staff/alice.test')).status, 403);
  assert.deepEqual([s.secretary!.info().open, s.secretary!.info().staff.length], [false, 2]);
  await s.recheckDomains(Date.now() + 10 * 86_400_000);
  assert.ok(s.store.getAccount(SUPPORT), 'has no DNS record, and needs none');
});
