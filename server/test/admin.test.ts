import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { dailyBackup } from '../src/backup.ts';
import { Database, MIGRATIONS } from '../src/db.ts';
import type { AdminInfo } from '../src/protocol.ts';
import { startServer } from './helpers.ts';

let s: Awaited<ReturnType<typeof startServer>>;
before(async () => { s = await startServer({}, 1, { adminDomains: ['boss.test'] }); });
after(() => s.stop());

test('the admin page is for admins', async () => {
  const [boss, user] = [await s.signedIn('boss.test'), await s.signedIn('user.test')];
  assert.equal((await boss.me()).admin, true);
  assert.equal((await user.me()).admin, false);
  for (const [method, path] of [['GET', '/api/admin'], ['PATCH', '/api/admin'], ['POST', '/api/admin/invites'], ['PUT', '/api/admin/bans/boss.test']]) {
    assert.equal((await user.api(method!, path!, method === 'GET' ? undefined : {})).status, 403);
    assert.equal((await s.device().api(method!, path!, method === 'GET' ? undefined : {})).status, 401);
  }
  const info = (await boss.api<AdminInfo>('GET', '/api/admin')).body;
  assert.deepEqual(info.accounts.map((a) => [a.domain, a.devices]).sort(), [['boss.test', 1], ['user.test', 1]]);
});

test('invite-only', async () => {
  const boss = await s.signedIn('boss.test');
  const member = await s.signedIn('member.test');
  await boss.api('PATCH', '/api/admin', { inviteOnly: true });
  assert.equal((await s.device().api('GET', '/api/info')).body.inviteOnly, true);
  const claim = (domain: string, invite?: string) => s.device().api('POST', '/api/claims', { domain, invite });
  assert.equal((await claim('new.test')).status, 403);
  assert.equal((await claim('new.test', 'WRONG')).status, 403);
  assert.equal((await claim('member.test')).status, 200, 'existing members can sign in again');
  assert.equal((await claim('boss.test')).status, 200);
  assert.ok(await member.me());

  const { code } = (await boss.api('POST', '/api/admin/invites', { note: 'for Ann' })).body;
  // Two people race with one invite: only one gets in.
  const [x, y] = [s.device(), s.device()];
  const claims = [
    (await x.api('POST', '/api/claims', { domain: 'x.test', invite: code.toLowerCase() })).body,
    (await y.api('POST', '/api/claims', { domain: 'y.test', invite: code })).body,
  ];
  for (const c of claims) s.dns.txt.set(c.record.name, [c.record.value]);
  assert.equal((await x.check(claims[0])).body.status, 'verified');
  assert.equal((await y.check(claims[1])).status, 403);
  assert.equal(s.store.getAccount('y.test'), undefined);
  assert.equal((await claim('z.test', code)).status, 403);
  assert.deepEqual((await boss.api<AdminInfo>('GET', '/api/admin')).body.invites.map((i) => [i.note, i.usedBy]), [['for Ann', 'x.test']]);

  const second = (await boss.api('POST', '/api/admin/invites')).body.code;
  await boss.api('DELETE', `/api/admin/invites/${second}`);
  assert.equal((await claim('z.test', second)).status, 403);
  await boss.api('PATCH', '/api/admin', { inviteOnly: false });
  assert.equal((await claim('z.test')).status, 200);
});

test('banning removes a domain and everything under it', async () => {
  const boss = await s.signedIn('boss.test');
  const [spam, sub, similar] = [await s.signedIn('spam.test'), await s.signedIn('a.b.spam.test'), await s.signedIn('notspam.test')];
  const pending = await s.device().claim('late.spam.test');
  const sock = await sub.connect();
  assert.equal((await boss.api('PUT', '/api/admin/bans/spam.test')).status, 204);
  await sock.closed();
  assert.equal((await spam.api('GET', '/api/me')).status, 401);
  assert.equal((await sub.api('GET', '/api/me')).status, 401);
  assert.ok(await similar.me());
  assert.equal((await s.device().api('POST', '/api/claims', { domain: 'x.spam.test' })).status, 403);
  s.dns.txt.set(pending.record.name, [pending.record.value]);
  assert.equal((await s.device().check(pending)).status, 403, 'also if they had already started');
  assert.equal((await boss.api('PUT', '/api/admin/bans/boss.test')).status, 400);
  await boss.api('DELETE', '/api/admin/bans/spam.test');
  assert.equal((await s.device().api('POST', '/api/claims', { domain: 'spam.test' })).status, 200);
});

test('a database from the first release upgrades with its data', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'm5r-old-'));
  const old = new DatabaseSync(join(dataDir, 'm5r.db'));
  old.exec(`${MIGRATIONS[0]}; PRAGMA user_version = 1;
    INSERT INTO accounts VALUES ('old.test', 'tok', 'anyone', 1, ${Date.now()}, NULL);
    INSERT INTO contacts VALUES ('old.test', 'pal.test', 'Pal');`);
  old.close();
  const upgraded = await startServer({}, 1, { dataDir });
  assert.deepEqual(upgraded.store.contacts('old.test').map((c) => c.name), ['Pal']);
  const pal = await upgraded.signedIn('pal.test');
  assert.equal((await pal.api('POST', '/api/messages', { to: { domain: 'old.test' }, body: 'hi', files: [], nonce: 'n' })).status, 200);
  await upgraded.stop();
  const again = await startServer({}, 1, { dataDir });
  assert.ok(again.store.getAccount('pal.test'), 'and starting again changes nothing');
  await again.stop();
  rmSync(dataDir, { recursive: true });
});

test('backups: one a day, a week of them, and they open', async () => {
  const dir = join(s.dataDir, 'backups');
  for (let day = 1; day <= 9; day++) await dailyBackup(s.db, dir, new Date(Date.UTC(2030, 0, day, 12)));
  await dailyBackup(s.db, dir, new Date(Date.UTC(2030, 0, 9, 18)));
  const files = readdirSync(dir).sort();
  assert.deepEqual([files.length, files[0], files.at(-1)], [7, 'm5r-2030-01-03.db', 'm5r-2030-01-09.db']);
  const copy = new Database(join(dir, files.at(-1)!));
  assert.ok(copy.get('SELECT 1 FROM accounts WHERE domain = ?', 'boss.test'));
  copy.close();
  await s.housekeep();
});

test('banners', async () => {
  const get = (path: string) => fetch(s.base + path);
  const res = await get('/banner/alice.com.png');
  assert.equal(res.headers.get('content-type'), 'image/png');
  const png = Buffer.from(await res.arrayBuffer());
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630]);
  assert.equal((await get('/banner.png')).status, 200);
  assert.equal((await get('/banner/%3Csvg%3E.png')).status, 404);
});
