import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Person } from '../src/protocol.ts';
import { ORIGIN, startServer, type Device } from './helpers.ts';

let s: Awaited<ReturnType<typeof startServer>>;
let [alice, bob]: Device[] = [];
before(async () => {
  s = await startServer();
  alice = await s.signedIn('alice.test');
  bob = await s.signedIn('bob.test');
});
after(() => s.stop());

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(500, 1)]);
const upload = (d: Device, body: Buffer) => fetch(`${s.base}/api/me/photo`, {
  method: 'PUT', headers: { origin: ORIGIN, cookie: d.cookie, 'content-type': 'application/octet-stream' }, body: new Uint8Array(body),
});
const look = async (d: Device, who: string) => (await d.api<Person[]>('GET', `/api/people?domains=${who}`)).body;

test('a name, cleaned up, that people who know you hear about', async () => {
  await bob!.api('PUT', '/api/contacts/alice.test', { name: '' });
  const b = await bob!.connect();
  assert.equal((await alice!.api('PUT', '/api/me/name', { name: '  Alice\u202e \n  Liddell ' })).status, 204);
  assert.deepEqual((await b.next('person')).person, { domain: 'alice.test', name: 'Alice Liddell', photo: null });
  assert.equal((await alice!.me()).name, 'Alice Liddell');
  await alice!.api('PUT', '/api/me/name', { name: '💚'.repeat(80) });
  assert.equal([...(await alice!.me()).name].length, 50);
  b.drop();
});

test('a picture', async () => {
  assert.equal((await upload(alice!, Buffer.from('<svg onload=alert(1)>'))).status, 400);
  assert.equal((await upload(alice!, Buffer.concat([JPEG, Buffer.alloc(300_000)]))).status, 413);
  assert.equal((await upload(alice!, JPEG)).status, 204);
  const { photo } = (await alice!.me());
  assert.deepEqual((await look(bob!, 'alice.test,nobody.test'))[0]!.photo, photo);
  const res = await fetch(`${s.base}/api/photos/${photo}`, { headers: { cookie: bob!.cookie } });
  assert.deepEqual([res.status, res.headers.get('content-type'), (await res.arrayBuffer()).byteLength], [200, 'image/jpeg', JPEG.length]);
  assert.equal((await fetch(`${s.base}/api/photos/${photo}`)).status, 401);
  await upload(alice!, JPEG);
  assert.notEqual((await alice!.me()).photo, photo, 'a new address, so that no old copy is shown');
  assert.equal((await alice!.api('DELETE', '/api/me/photo')).status, 204);
  assert.equal((await alice!.me()).photo, null);
});

test('people you blocked see nothing', async () => {
  await alice!.api('PUT', '/api/blocks/bob.test');
  assert.deepEqual(await look(bob!, 'alice.test'), []);
  const b = await bob!.connect();
  await alice!.api('PUT', '/api/me/name', { name: 'Secret' });
  await b.quiet();
  b.drop();
});
