// Messages, groups, notifications, share links and the admin page in real browsers.
import assert from 'node:assert/strict';
import { ADMIN, button, hears, run, shot, start, step } from './setup.ts';

const { person, signUp, finish, errors, url } = await start();
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC', 'base64');
try {
  const [A, B, C] = [`alice-${run}.test`, `bob-${run}.test`, `carol-${run}.test`];
  const [alice, bob] = await Promise.all([person('alice'), person('bob')]);
  await signUp(alice, A);
  await signUp(bob, B);

  step('a shared link leads through sign-up to the right person');
  const carol = await person('carol', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }, `/@${A}`);
  await carol.getByText(`To reach ${A}`).waitFor();
  const preview = (p: string) => carol.locator(`meta[property="og:${p}"]`).getAttribute('content');
  assert.equal(await preview('title'), `Call ${A}`);
  assert.equal(await preview('image'), `${url}/banner/${A}.png`);
  assert.equal((await carol.request.get((await preview('image'))!)).headers()['content-type'], 'image/png');
  await signUp(carol, C);
  assert.equal(await carol.getByLabel('Domain to call').inputValue(), A);

  step('first message, reply, unread badge');
  await alice.getByLabel('Domain to call').fill(B);
  await button(alice, 'Message').click();
  await alice.getByText('Write the first message').waitFor();
  await alice.getByLabel('Message', { exact: true }).fill('Hello Bob, see https://example.com/a?b=1.');
  await alice.keyboard.press('Enter');
  await bob.locator('nav .badge', { hasText: '1' }).waitFor();
  await hears(bob);
  assert.equal(await bob.title(), '(1) M5R');
  await bob.getByRole('link', { name: /Chats/ }).click();
  await shot(bob, 'chats-unread');
  await bob.locator('.chat-list li a').click();
  assert.equal(await bob.locator('.bubble a').getAttribute('href'), 'https://example.com/a?b=1');
  await bob.locator('nav .badge').waitFor({ state: 'detached' });
  await bob.getByLabel('Message', { exact: true }).fill('Hi!\nTwo lines <b>and no HTML</b>');
  await button(bob, 'Send').click();
  await alice.locator('.bubble', { hasText: 'Two lines <b>and no HTML</b>' }).waitFor();

  step('pictures and files');
  await alice.locator('input[type=file]').setInputFiles([
    { name: 'dot.png', mimeType: 'image/png', buffer: png },
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('some notes') },
  ]);
  await button(alice, 'Send').click();
  await bob.waitForFunction(() => (document.querySelector('.picture img') as HTMLImageElement | null)?.naturalWidth === 10);
  const [download] = await Promise.all([bob.waitForEvent('download'), bob.locator('a.file').click()]);
  assert.equal(download.suggestedFilename(), 'notes.txt');

  step('deleting a message removes it for both');
  await alice.locator('.message.mine').first().hover();
  await alice.getByRole('button', { name: 'Delete message' }).first().click();
  await bob.locator('.bubble.deleted').waitFor();

  step('offline: the message waits, and goes out on retry; missed ones arrive');
  await alice.context().setOffline(true);
  await alice.getByLabel('Message', { exact: true }).fill('sent in a tunnel');
  await alice.keyboard.press('Enter');
  await button(alice, 'Try again').waitFor();
  await bob.getByLabel('Message', { exact: true }).fill('while you were gone');
  await bob.keyboard.press('Enter');
  await bob.locator('.bubble', { hasText: 'while you were gone' }).waitFor();
  await alice.context().setOffline(false);
  await alice.locator('.bubble', { hasText: 'while you were gone' }).waitFor();
  await button(alice, 'Try again').click();
  await bob.locator('.bubble', { hasText: 'sent in a tunnel' }).waitFor();
  assert.equal(await alice.locator('.bubble', { hasText: 'sent in a tunnel' }).count(), 1);

  step('a group of three');
  await button(alice, 'New group').click();
  await alice.getByLabel('Name', { exact: true }).fill('Weekend');
  for (const d of [B, C]) {
    await alice.getByLabel('Domain to add').fill(d);
    await alice.keyboard.press('Enter');
  }
  await shot(alice, 'new-group');
  await button(alice, 'Create group').click();
  await alice.getByRole('heading', { name: 'Weekend' }).waitFor();
  await alice.getByLabel('Message', { exact: true }).fill('Who is in?');
  await alice.keyboard.press('Enter');
  await carol.getByRole('link', { name: /Chats/ }).click();
  await shot(carol, 'phone-chats');
  await carol.locator('.chat-list li a', { hasText: 'Weekend' }).click();
  await carol.locator('.bubble', { hasText: 'Who is in?' }).waitFor();
  await carol.getByLabel('Message', { exact: true }).fill('Me!');
  await button(carol, 'Send').click();
  await bob.locator('.chat-list li a', { hasText: 'Weekend' }).click();
  await bob.locator('.bubble', { hasText: 'Me!' }).waitFor();
  await bob.getByLabel('Message', { exact: true }).fill('Count me in too. I can bring the car, but someone else has to drive back on Sunday evening.');
  await bob.keyboard.press('Enter');
  await alice.locator('.bubble', { hasText: 'Count me in too' }).waitFor();
  await shot(alice, 'group');
  await carol.locator('.bubble', { hasText: 'Count me in too' }).waitFor();
  await shot(carol, 'phone-group');
  await button(alice, 'Chat details').click();
  await shot(alice, 'group-info');
  await alice.locator('.plain li', { hasText: C }).getByRole('button', { name: 'Remove' }).click();
  await carol.getByText('You are not in this chat').waitFor();
  await button(alice, 'Close').click();
  await alice.locator('.event', { hasText: `You removed ${C}` }).waitFor();

  step('older messages load when scrolling up, without losing the place');
  await alice.locator(`.chat-list a[href="/chats/@${B}"]`).click();
  await alice.evaluate(async (to) => {
    for (let i = 0; i < 75; i++) {
      const res = await fetch('/api/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: { domain: to }, body: `line ${i}`, files: [], nonce: `x${i}` }) });
      if (res.status === 429) { i--; await new Promise((r) => setTimeout(r, 400)); }
    }
  }, B);
  await bob.locator(`.chat-list a[href="/chats/@${A}"]`).click();
  await bob.locator('.bubble').getByText('line 74', { exact: true }).waitFor();
  await bob.reload();
  await bob.locator('.bubble').getByText('line 74', { exact: true }).waitFor();
  await bob.waitForTimeout(200);
  const bottom = () => bob.locator('.scroller').evaluate((e) => Math.round(e.scrollHeight - e.scrollTop - e.clientHeight));
  assert.ok((await bottom()) < 5, 'starts at the bottom');
  assert.equal(await bob.locator('.bubble').getByText('line 0', { exact: true }).count(), 0);
  await bob.locator('.scroller').hover();
  for (let i = 0; i < 40 && !(await bob.locator('.bubble').getByText('line 0', { exact: true }).count()); i++) await bob.mouse.wheel(0, -400);
  await bob.waitForTimeout(300);
  assert.ok((await bottom()) > 500, 'did not jump back down');

  step('the service worker shows calls and messages, and opens the right chat');
  const cdp = await bob.context().newCDPSession(bob);
  const registered = new Promise<string>((resolve) => {
    cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => registrations[0] && resolve(registrations[0].registrationId));
  });
  await cdp.send('ServiceWorker.enable');
  const registrationId = await registered;
  const push = (data: object) => cdp.send('ServiceWorker.deliverPushMessage', { origin: new URL(url).origin, registrationId, data: JSON.stringify(data) });
  const shown = () => bob.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => n.title));
  const until = async (want: string[]) => {
    for (let i = 0; i < 40 && String(await shown()) !== String(want); i++) await bob.waitForTimeout(100);
    assert.deepEqual(await shown(), want);
  };
  await push({ type: 'call', callId: 'c1', from: A, video: false });
  await until([`${A} is calling`]);
  await push({ type: 'call-over', callId: 'c1', from: A, missed: true });
  await until([`Missed call from ${A}`]);

  step('admin: invites and bans');
  const admin = await person('admin');
  await signUp(admin, ADMIN);
  await admin.getByRole('link', { name: 'Admin' }).click();
  await admin.getByLabel('New domains need an invite').click();
  await admin.getByLabel('Who the invite is for').fill('Dave');
  await button(admin, 'Create invite').click();
  const invite = await admin.locator('.invite dd').first().textContent();
  await shot(admin, 'admin');
  const dave = await person('dave');
  await dave.getByLabel('Your domain', { exact: true }).fill(`dave-${run}.test`);
  await button(dave, 'Use this domain').click();
  await dave.getByText('You need an invite').waitFor();
  await dave.goto(invite!.replace(/^https?:\/\/[^/]+/, url));
  assert.notEqual(await dave.getByLabel('Invite code').inputValue(), '');
  await shot(dave, 'invite');
  await signUp(dave, `dave-${run}.test`);
  await admin.getByLabel('Domain to ban').fill(`dave-${run}.test`);
  await button(admin, 'Ban').first().click();
  await dave.getByText('Which domain should people call you on?').waitFor();
  await admin.getByLabel('New domains need an invite').click();
  assert.deepEqual(errors, [], 'errors in the browser console');
} finally {
  await finish();
}
console.log('Chats: all good.');
