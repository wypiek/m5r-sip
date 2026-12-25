import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { normalizeDomain } from '../src/domain.ts';
import { RELEASE_AFTER } from '../src/store.ts';
import { ORIGIN, Socket, startServer } from './helpers.ts';

let s: Awaited<ReturnType<typeof startServer>>;
before(async () => { s = await startServer({}, 2); });
after(() => s.stop());

test('domains are normalised, and junk is rejected', () => {
  const ok: Record<string, string> = {
    'Alice.COM': 'alice.com',
    ' https://call.alice.com/path?x ': 'call.alice.com',
    'alice.com.': 'alice.com',
    'bücher.de': 'xn--bcher-kva.de',
    'аpple.com': 'xn--pple-43d.com', // Cyrillic а
  };
  for (const [input, want] of Object.entries(ok)) assert.equal(normalizeDomain(input), want, input);
  for (const bad of ['', 'alice', '127.0.0.1', '0x7f.1', '[::1]', 'a..b', '-a.com', 'a b.com', 'me@a.com', 'a.com:80', '_x.a.com', 'a.123', `${'a'.repeat(64)}.com`, `${'abcd.'.repeat(50)}com`, 5, null, {}]) {
    assert.equal(normalizeDomain(bad), null, String(bad));
  }
});

test('a domain is only yours once your record is in DNS', async () => {
  const d = s.device();
  const claim = await d.claim('Alice.test');
  assert.deepEqual([claim.domain, claim.record.type, claim.record.name, claim.taken], ['alice.test', 'TXT', '_m5r.alice.test', false]);
  assert.equal((await d.check(claim)).body.status, 'pending');
  assert.equal((await d.api('GET', '/api/me')).status, 401);

  // Other TXT records alongside ours are fine; one resolver seeing it is enough.
  s.allDns[1]!.txt.set('_m5r.alice.test', ['something else', claim.record.value]);
  const other = s.device();
  assert.equal((await other.check({ ...claim, secret: 'guess' })).status, 404, 'the public record alone is not enough');
  const res = await d.check(claim);
  assert.equal(res.body.status, 'verified');
  assert.match(res.setCookie!, /^__Host-m5r=.*HttpOnly.*Secure.*SameSite=Strict/);
  assert.equal((await d.me()).domain, 'alice.test');
  assert.equal((await d.check(claim)).status, 404, 'claims are single use');
});

test("someone else's record does not verify your claim", async () => {
  const [mine, theirs] = [s.device(), s.device()];
  const [a, b] = [await mine.claim('contested.test'), await theirs.claim('contested.test')];
  s.dns.txt.set(a.record.name, [a.record.value]);
  assert.equal((await theirs.check(b)).body.status, 'pending');
  assert.equal((await mine.check(a)).body.status, 'verified');
});

test('DNS trouble is reported as such', async () => {
  const d = s.device();
  const claim = await d.claim('flaky.test');
  for (const dns of s.allDns) dns.state.broken = true;
  assert.equal((await d.check(claim)).body.status, 'dns-error');
  for (const dns of s.allDns) dns.state.broken = false;
});

test('a new claim takes the domain over and wipes what was there', async () => {
  const old = await s.signedIn('sold.test');
  await old.api('PUT', '/api/contacts/friend.test', { name: 'Friend' });
  const sock = await old.connect();

  const buyer = s.device();
  const claim = await buyer.claim('sold.test');
  assert.equal(claim.taken, true);
  s.dns.txt.set(claim.record.name, [claim.record.value]);
  await buyer.check(claim);

  await sock.closed();
  assert.equal((await old.api('GET', '/api/me')).status, 401);
  const me = await buyer.me();
  assert.deepEqual([me.contacts, me.history, me.devices.length], [[], [], 1]);
});

test('link codes add a device, once', async () => {
  const first = await s.signedIn('multi.test');
  const { body } = await first.api('POST', '/api/link-codes');
  const second = s.device();
  assert.equal((await second.api('POST', '/api/link', { code: body.code.toLowerCase().replace('-', ' ') })).status, 200);
  assert.equal((await s.device().api('POST', '/api/link', { code: body.code })).status, 400);

  const me = await second.me();
  assert.equal(me.devices.length, 2);
  const sock = await second.connect();
  await first.api('DELETE', `/api/devices/${me.devices.find((d) => d.current)!.id}`);
  await sock.closed();
  assert.equal((await second.api('GET', '/api/me')).status, 401);
  assert.equal((await first.me()).devices.length, 1);
});

test("you cannot sign out someone else's device", async () => {
  const [a, b] = [await s.signedIn('one.test'), await s.signedIn('two.test')];
  await a.api('DELETE', `/api/devices/${(await b.me()).devices[0]!.id}`);
  assert.equal((await b.me()).devices.length, 1);
});

test('contacts, blocks and settings', async () => {
  const d = await s.signedIn('people.test');
  assert.equal((await d.api('PUT', '/api/contacts/Bob.test', { name: ' Bob ' })).status, 204);
  assert.equal((await d.api('PUT', '/api/contacts/people.test', { name: 'me' })).status, 400);
  assert.equal((await d.api('PUT', '/api/contacts/nonsense', {})).status, 400);
  await d.api('PUT', '/api/blocks/spam.test');
  await d.api('PATCH', '/api/me', { callPolicy: 'contacts' });
  assert.equal((await d.api('PATCH', '/api/me', { callPolicy: 'x' })).status, 400);
  const me = await d.me();
  assert.deepEqual([me.contacts, me.blocks, me.callPolicy], [[{ domain: 'bob.test', name: 'Bob' }], ['spam.test'], 'contacts']);
  await d.api('DELETE', '/api/me');
  assert.equal((await d.api('GET', '/api/me')).status, 401);
});

test('a domain is released only after its record has been gone for days', async () => {
  const d = await s.signedIn('expired.test');
  const claim = `_m5r.expired.test`;
  const value = s.dns.txt.get(claim)!;
  const DAY = 24 * 3600_000;
  const now = Date.now();

  s.dns.txt.delete(claim);
  await s.recheckDomains(now + DAY);
  assert.equal((await d.me()).releaseAt, now + DAY + RELEASE_AFTER);

  s.dns.txt.set(claim, value);
  await s.recheckDomains(now + 2 * DAY);
  assert.equal((await d.me()).releaseAt, null, 'putting it back cancels the release');

  s.dns.txt.delete(claim);
  await s.recheckDomains(now + 3 * DAY);
  for (const dns of s.allDns) dns.state.broken = true;
  await s.recheckDomains(now + 30 * DAY);
  assert.ok(await d.me(), 'a DNS outage never releases a domain');
  for (const dns of s.allDns) dns.state.broken = false;

  await s.recheckDomains(now + 31 * DAY);
  assert.equal((await d.api('GET', '/api/me')).status, 401);
});

test('other origins are kept out', async () => {
  const d = await s.signedIn('csrf.test');
  const evil = { origin: 'https://evil.m5r.test' };
  assert.equal((await d.api('DELETE', '/api/me', undefined, evil)).status, 403);
  assert.ok(await d.me());

  const refused = (sock: Socket) => new Promise<number>((r) => sock.ws.on('unexpected-response', (_q, res) => r(res.statusCode!)));
  assert.equal(await refused(new Socket(s.base, d.cookie, evil.origin)), 403);
  assert.equal(await refused(new Socket(s.base, '')), 401);
  assert.equal(await refused(new Socket(s.base, '__Host-m5r=nope', ORIGIN)), 401);
});

test('claims are rate limited per address, as reported by the proxy', async () => {
  const [a, b] = [s.device(), s.device()];
  let last = 200;
  for (let i = 0; i < 21; i++) last = (await a.api('POST', '/api/claims', { domain: `n${i}.test` })).status;
  assert.equal(last, 429);
  assert.equal((await b.api('POST', '/api/claims', { domain: 'fresh.test' })).status, 200);
});
