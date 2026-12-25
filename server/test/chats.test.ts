import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { Chat, Message } from '../src/protocol.ts';
import { startServer, type Device } from './helpers.ts';

let s: Awaited<ReturnType<typeof startServer>>;
before(async () => { s = await startServer(); });
after(() => s.stop());

let n = 0;
async function people(...names: string[]) {
  n++;
  const domains = names.map((x) => `${x}${n}.test`);
  return { domains, devices: await Promise.all(domains.map((d) => s.signedIn(d))) };
}
let nonce = 0;
const say = (d: Device, to: { domain: string } | { chatId: string }, body: string, files: string[] = []) =>
  d.api('POST', '/api/messages', { to, body, files, nonce: `n${++nonce}` });
const chats = async (d: Device) => (await d.api<Chat[]>('GET', '/api/chats')).body;
const history = async (d: Device, id: string) => {
  const res = await d.api<{ messages: Message[]; more: boolean }>('GET', `/api/chats/${id}/messages`);
  return res.status === 200 ? res.body.messages.map((m) => (m.event ? `[${m.sender} ${m.event} ${m.body}]` : m.deleted ? '(deleted)' : m.body)) : res.status;
};

test('two people write to each other', async () => {
  const { domains: [A, B], devices: [a, b] } = await people('a', 'b');
  const sock = await b!.connect();
  const sent = await say(a!, { domain: B!.toUpperCase() }, '  hello <b>  ');
  assert.equal(sent.status, 200);
  const { message } = await sock.next('message');
  assert.deepEqual([message.sender, message.body], [A, 'hello <b>']);

  const [chat] = await chats(b!);
  assert.deepEqual([chat!.kind, chat!.peer, chat!.unread, chat!.last!.body], ['direct', A, 1, 'hello <b>']);
  // Both directions end up in the same chat.
  const reply = await say(b!, { domain: A! }, 'hi');
  assert.equal(reply.body.chatId, chat!.id);
  assert.deepEqual(await history(a!, chat!.id), ['hello <b>', 'hi']);
  assert.equal((await chats(b!))[0]!.unread, 0, 'answering counts as reading');
  assert.equal((await chats(a!))[0]!.unread, 1);
  await a!.api('PUT', `/api/chats/${chat!.id}/read`, { upTo: reply.body.id });
  assert.equal((await chats(a!))[0]!.unread, 0);
});

test('sending the same thing twice posts it once', async () => {
  const { domains: [, B], devices: [a] } = await people('a', 'b');
  const msg = { to: { domain: B }, body: 'once', files: [], nonce: 'same' };
  const [x, y] = [await a!.api('POST', '/api/messages', msg), await a!.api('POST', '/api/messages', msg)];
  assert.equal(x.body.id, y.body.id);
  assert.deepEqual(await history(a!, x.body.chatId), ['once']);
});

test('messages that are refused', async () => {
  const { domains: [A, B], devices: [a, b] } = await people('a', 'b');
  const status = async (...args: Parameters<typeof say>) => (await say(...args)).status;
  assert.equal(await status(a!, { domain: B! }, '   '), 400);
  assert.equal(await status(a!, { domain: B! }, 'x'.repeat(4001)), 400);
  assert.equal(await status(a!, { domain: A! }, 'me'), 400);
  assert.equal(await status(a!, { domain: 'nobody.test' }, 'x'), 404);
  assert.equal(await status(a!, { chatId: 'nope' }, 'x'), 404);

  await b!.api('PATCH', '/api/me', { callPolicy: 'contacts' });
  assert.equal(await status(a!, { domain: B! }, 'x'), 403);
  // Writing to someone lets them answer.
  await say(b!, { domain: A! }, 'question?');
  assert.equal(await status(a!, { domain: B! }, 'answer'), 200);
  await b!.api('PUT', `/api/blocks/${A}`);
  assert.equal(await status(a!, { domain: B! }, 'x'), 403);
  assert.equal(await status(b!, { domain: A! }, 'x'), 400, 'no writing to someone you blocked');
});

test('outsiders see nothing', async () => {
  const { domains: [, B], devices: [a, , eve] } = await people('a', 'b', 'eve');
  const file = (await a!.upload('x.txt', 'text/plain', 'secret')).body;
  const { chatId, id } = (await say(a!, { domain: B! }, 'private', [file.id])).body;
  assert.equal(await history(eve!, chatId), 404);
  for (const [method, path, body] of [
    ['GET', `/api/files/${file.id}`], ['DELETE', `/api/messages/${id}`], ['DELETE', `/api/chats/${chatId}`],
    ['PUT', `/api/chats/${chatId}/muted`, { muted: true }], ['PATCH', `/api/chats/${chatId}`, { name: 'x' }],
  ] as const) assert.equal((await eve!.api(method, path, body)).status, 404, `${method} ${path}`);
  assert.equal((await say(eve!, { chatId }, 'let me in')).status, 404);
});

test('groups: create, talk, add, remove, leave', async () => {
  const { domains: [A, B, C, D], devices: [a, b, c, d] } = await people('a', 'b', 'c', 'd');
  const made = await a!.api('POST', '/api/chats', { name: ' The  Group ', members: [B, C, C, A] });
  assert.equal(made.status, 200);
  const { id } = made.body;
  const [chat] = await chats(b!);
  assert.equal(chat!.name, 'The Group');
  assert.deepEqual(chat!.members.map((m) => m.admin), [true, false, false]);

  const sock = await c!.connect();
  await say(b!, { chatId: id }, 'before d');
  assert.equal((await sock.next('message')).message.body, 'before d');

  assert.equal((await b!.api('PUT', `/api/chats/${id}/members/${D}`)).status, 403, 'only admins add people');
  assert.equal((await a!.api('PUT', `/api/chats/${id}/members/${D}`)).status, 204);
  assert.equal((await a!.api('PUT', `/api/chats/${id}/members/${D}`)).status, 400);
  await say(b!, { chatId: id }, 'after d');
  assert.deepEqual(await history(d!, id), [`[${A} added ${D}]`, 'after d'], 'newcomers do not see what came before');

  await a!.api('PATCH', `/api/chats/${id}`, { name: 'Renamed' });
  assert.equal((await c!.api('PATCH', `/api/chats/${id}`, { name: 'x' })).status, 403);
  await a!.api('DELETE', `/api/chats/${id}/members/${B}`);
  assert.equal(await history(b!, id), 404);
  assert.equal((await say(b!, { chatId: id }, 'x')).status, 404);

  // The admin leaves: whoever has been there longest takes over.
  await a!.api('DELETE', `/api/chats/${id}`);
  assert.deepEqual((await chats(c!))[0]!.members, [{ domain: C, admin: true }, { domain: D, admin: false }]);
  await c!.api('DELETE', '/api/me');
  assert.deepEqual((await chats(d!))[0]!.members, [{ domain: D, admin: true }], 'also when an account disappears');
  await d!.api('DELETE', `/api/chats/${id}`);
  assert.equal(s.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?', id)!.n, 0, 'an empty group is erased');
});

test('nobody can be pulled into a group against their settings', async () => {
  const { domains: [A, B, C], devices: [a, b, c] } = await people('a', 'b', 'c');
  await b!.api('PATCH', '/api/me', { callPolicy: 'contacts' });
  await c!.api('PUT', `/api/blocks/${A}`);
  const make = async (...members: string[]) => (await a!.api('POST', '/api/chats', { name: 'g', members })).status;
  assert.equal(await make(B!), 403);
  assert.equal(await make(C!), 403);
  assert.equal(await make('ghost.test'), 404);
  assert.equal(await make(), 400);
  assert.equal(await make(A!), 400);
});

test('the next owner of a domain cannot read the old messages', async () => {
  const { domains: [A, B], devices: [a, b] } = await people('a', 'b');
  const file = (await b!.upload('pic.png', 'image/png', 'png')).body;
  const { chatId } = (await say(b!, { domain: A! }, 'for the old owner', [file.id])).body;
  const group = (await b!.api('POST', '/api/chats', { name: 'g', members: [A] })).body.id;

  const buyer = await s.signedIn(A!);
  assert.equal((await a!.api('GET', '/api/chats')).status, 401);
  assert.deepEqual(await chats(buyer), []);
  assert.equal(await history(buyer, group), 404);

  await say(b!, { chatId }, 'still you?');
  assert.deepEqual(await history(buyer, chatId), ['still you?']);
  assert.equal((await buyer.api('GET', `/api/files/${file.id}`)).status, 404);
  assert.deepEqual(await history(b!, chatId), ['for the old owner', `[${A} new-owner ]`, 'still you?'], 'and the other side is warned');
});

test('deleting a chat hides it for you only, until someone writes again', async () => {
  const { domains: [A, B], devices: [a, b] } = await people('a', 'b');
  const { chatId } = (await say(a!, { domain: B! }, 'one')).body;
  await b!.api('DELETE', `/api/chats/${chatId}`);
  assert.deepEqual(await chats(b!), []);
  assert.deepEqual(await history(a!, chatId), ['one']);
  await say(a!, { domain: B! }, 'two');
  assert.deepEqual(await history(b!, chatId), ['two']);
  assert.equal((await chats(b!))[0]!.peer, A);
});

test('taking a message back removes its text and files for everyone', async () => {
  const { domains: [, B], devices: [a, b] } = await people('a', 'b');
  const file = (await a!.upload('x.bin', 'x/y', 'data')).body;
  const { chatId, id } = (await say(a!, { domain: B! }, 'oops', [file.id])).body;
  assert.equal((await b!.api('DELETE', `/api/messages/${id}`)).status, 404, 'only your own');
  const sock = await b!.connect();
  await a!.api('DELETE', `/api/messages/${id}`);
  const { message } = await sock.next('message');
  assert.deepEqual([message.id, message.deleted, message.body, message.files], [id, true, '', []]);
  assert.deepEqual(await history(b!, chatId), ['(deleted)']);
  assert.equal((await b!.api('GET', `/api/files/${file.id}`)).status, 404);
  assert.ok(readdirSync(join(s.dataDir, 'files')).includes(file.id));
  await s.files.prune();
  assert.ok(!readdirSync(join(s.dataDir, 'files')).includes(file.id), 'and from disk');
});

test('files: contents, names, limits', async () => {
  const { domains: [, B], devices: [a, b] } = await people('a', 'b');
  const get = async (id: string) => {
    const res = await fetch(`${s.base}/api/files/${id}`, { headers: { cookie: b!.cookie } });
    return { type: res.headers.get('content-type'), disposition: res.headers.get('content-disposition'), csp: res.headers.get('content-security-policy'), body: await res.text() };
  };
  const page = (await a!.upload('../../e"vil\n é.html', 'text/html', '<script>alert(1)</script>')).body;
  const pic = (await a!.upload('p.png', 'image/png', 'PNG')).body;
  assert.equal(page.name, '....e"vil é.html');
  assert.equal((await b!.api('GET', `/api/files/${pic.id}`)).status, 404, 'not before it is sent');
  assert.equal((await say(b!, { domain: 'a.test' }, 'x', [pic.id])).status, 404);
  await say(a!, { domain: B! }, '', [page.id, pic.id]);

  const html = await get(page.id);
  assert.equal(html.type, 'application/octet-stream', 'never served as a page');
  assert.match(html.disposition!, /^attachment; filename\*=UTF-8''....e%22vil%20%C3%A9.html$/);
  assert.match(html.csp!, /sandbox/);
  assert.equal(html.body, '<script>alert(1)</script>');
  const image = await get(pic.id);
  assert.deepEqual([image.type, image.body], ['image/png', 'PNG']);

  assert.equal((await say(a!, { domain: B! }, 'again', [pic.id])).status, 400, 'a file goes with one message');
  assert.equal((await a!.upload('big', 'x/y', Buffer.alloc(1024 * 1024 + 1))).status, 413);
  assert.equal((await a!.upload('empty', 'x/y', '')).status, 400);
  assert.equal((await a!.upload('1', 'x/y', Buffer.alloc(1024 * 1024))).status, 200);
  assert.equal((await a!.upload('2', 'x/y', Buffer.alloc(1024 * 1024))).status, 413, 'over the quota');
  assert.equal(readdirSync(join(s.dataDir, 'files')).length, s.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM files')!.n, 'failed uploads leave nothing behind');
});

test('long chats load page by page', async () => {
  const { domains: [, B], devices: [a] } = await people('a', 'b');
  const { chatId } = (await say(a!, { domain: B! }, 'm0')).body;
  s.db.tx(() => {
    for (let i = 1; i < 120; i++) s.db.run('INSERT INTO messages (chat_id, sender, body, sent_at) VALUES (?, ?, ?, 0)', chatId, 'x', `m${i}`);
  });
  const seen: string[] = [];
  let before = '';
  for (let more = true; more;) {
    const { body } = await a!.api('GET', `/api/chats/${chatId}/messages${before}`);
    seen.unshift(...body.messages.map((m: Message) => m.body));
    before = `?before=${body.messages[0].id}`;
    more = body.more;
  }
  assert.deepEqual(seen, Array.from({ length: 120 }, (_, i) => `m${i}`));
});

test('flooding is limited', async () => {
  const { domains: [, B], devices: [a] } = await people('a', 'b');
  const statuses = [];
  for (let i = 0; i < 45; i++) statuses.push((await say(a!, { domain: B! }, 'spam')).status);
  assert.equal(statuses[30], 200);
  assert.equal(statuses[44], 429);
});
