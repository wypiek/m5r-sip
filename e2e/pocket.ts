// M5R on a phone: first in a browser that pretends to be the Android app, then
// as a website. The real app is tested in android.ts, which needs a phone or an
// emulator.
import assert from 'node:assert/strict';
import { devices, type Locator, type Page } from 'playwright';
import { CALL, button, run, shot as photo, start, step } from './setup.ts';

const { person, signUp, finish, errors, url } = await start();
const { defaultBrowserType: _, ...pixel } = devices['Pixel 7']!;
const [A, B] = [`alice-${run}.test`, `bob-${run}.test`];
const told = (page: Page) => page.evaluate(() => (window as any).told as { t: string; [k: string]: unknown }[]);
const last = async (page: Page, t: string) => (await told(page)).findLast((m) => m.t === t);
const tell = (page: Page, msg: object) => page.evaluate((detail) => void dispatchEvent(new CustomEvent('m5r-native', { detail })), msg);
const back = (page: Page) => tell(page, { t: 'back' });
const tab = (page: Page, name: RegExp) => page.locator('.tabs').getByRole('link', { name }).tap();
async function bars(page: Page, top: string, bottom: string) {
  for (let i = 0; i < 30; i++) {
    const m = await last(page, 'bars');
    if (m?.top === top && m.bottom === bottom) return;
    await page.waitForTimeout(100);
  }
  assert.fail(`bars are ${JSON.stringify(await last(page, 'bars'))}, not ${top} and ${bottom}`);
}
const shot = async (page: Page, name: string) => {
  await page.waitForTimeout(250); // Things slide into place.
  await photo(page, name);
};
async function fits(page: Page, ...all: Locator[]) {
  const { width, height } = page.viewportSize()!;
  for (const el of all) {
    const box = (await el.boundingBox())!;
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height, `cut off: ${el}`);
  }
}
const BLACK = '#0b0d08';
const PAPER = process.env.DARK ? '#1b1f16' : '#eef1ec';

try {
  step('sign up');
  const bob = await person('bob', { ...pixel, userAgent: `${pixel.userAgent} M5R-Android/1.0.0` }, '/', () => {
    const w = window as any;
    w.told = [];
    delete (ServiceWorkerRegistration.prototype as any).getNotifications; // As in Android's WebView.
    w.m5rNative = { postMessage: (json: string) => w.told.push(JSON.parse(json)) };
  });
  await bob.getByLabel('Your domain', { exact: true }).waitFor();
  await shot(bob, 'pocket-sign-in');
  await signUp(bob, B);
  const alice = await person('alice');
  await signUp(alice, A);
  await bars(bob, BLACK, BLACK);
  await shot(bob, 'pocket-phone');

  step('add someone to the book');
  await bob.getByLabel('Domain to call').fill(A);
  await shot(bob, 'pocket-typed');
  await button(bob, 'Add to book').first().tap();
  await bob.getByLabel(`Name for ${A}`).fill('Alice');
  await bob.locator('.person').getByRole('button', { name: 'Add to book' }).tap();
  await bob.locator('.person').waitFor({ state: 'detached' });
  await tab(bob, /People/);
  await bars(bob, PAPER, BLACK);
  await shot(bob, 'pocket-people');
  await bob.locator('.listing', { hasText: 'Alice' }).tap();
  await bob.getByRole('dialog', { name: 'Alice' }).waitFor();
  await bars(bob, process.env.DARK ? '#0c0e0a' : '#6b6c6a', PAPER); // Dimmed, like the page behind the card.
  await shot(bob, 'pocket-person');
  assert.ok(await last(bob, 'tick'));

  step('back closes one thing at a time, then leaves');
  await back(bob);
  await bob.locator('.person').waitFor({ state: 'detached' });
  assert.equal(new URL(bob.url()).pathname, '/people');
  await back(bob);
  await bob.locator('.telephone').getByRole('link', { name: 'Settings' }).tap();
  await bob.getByRole('heading', { name: 'Settings' }).waitFor();
  await bars(bob, PAPER, PAPER);
  await shot(bob, 'pocket-settings');
  await back(bob);
  await bob.getByLabel('Domain to call').waitFor();
  assert.equal(await last(bob, 'background'), undefined);
  await back(bob);
  assert.ok(await last(bob, 'background'));

  step('a call fills the screen, and can be tucked away to write');
  await tab(bob, /People/);
  await bob.locator('.listing', { hasText: 'Alice' }).tap();
  await alice.getByLabel('Domain to call').fill(B);
  await button(alice, 'Call').click();
  await bob.getByText('Incoming call').waitFor();
  await bars(bob, '#ffc31f', '#ffc31f');
  await shot(bob, 'pocket-ringing');
  await button(bob, 'Answer').tap();
  await alice.locator('.telephone.live').waitFor();
  await bars(bob, '#0d5f3c', '#0d5f3c');
  await button(bob, 'Speaker').tap();
  assert.equal((await last(bob, 'speaker'))!.on, true);
  await tell(bob, { t: 'speaker', on: true });
  await bob.locator('[aria-pressed=true]', { hasText: 'Speaker' }).waitFor();
  await shot(bob, 'pocket-live');
  await button(bob, 'Message').tap();
  await bob.getByRole('textbox', { name: 'Message' }).fill('Writing while we talk');
  await button(bob, 'Send').tap();
  await bob.locator('.bubble', { hasText: 'Writing while we talk' }).waitFor();
  await bars(bob, '#0d5f3c', PAPER);
  await shot(bob, 'pocket-tucked');
  assert.equal(await alice.locator('.telephone.live').count(), 1);
  await bob.locator('.strip').tap();
  await button(bob, 'Options').tap();
  await bob.getByText('Safety code').waitFor();
  await back(bob);
  await bob.getByText('Safety code').waitFor({ state: 'detached' });
  await back(bob);
  await bob.locator('.strip').tap();

  step('video');
  await button(alice, 'Start camera').click();
  await button(bob, 'Start camera').tap();
  await bob.locator('.telephone.wide .self-view').waitFor();
  await bob.waitForFunction(() => (document.querySelector('.remote') as HTMLVideoElement).videoWidth > 0);
  await bars(bob, BLACK, BLACK);
  await shot(bob, 'pocket-video');
  await button(bob, 'Hang up').tap();
  await alice.locator(CALL).waitFor({ state: 'detached' });

  step('calls and chats');
  await tab(bob, /Phone/).catch(() => back(bob)); // Still in the chat, which has no tabs.
  await tab(bob, /Calls/);
  await bob.locator('.listing', { hasText: 'Alice' }).waitFor();
  await shot(bob, 'pocket-calls');
  await tab(bob, /Chats/);
  await bob.locator('.chat-list li').waitFor();
  await shot(bob, 'pocket-chats');
  assert.ok(await bob.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing sticks out at the side');

  step('an open page does not hide a call');
  await tab(bob, /Phone/);
  await bob.locator('.telephone').getByRole('link', { name: 'Settings' }).tap();
  await button(alice, 'Call').click();
  await button(bob, 'Decline').tap();
  await alice.locator('.call-status', { hasText: 'Declined' }).waitFor();
  await back(bob);

  step('with the keyboard open, what matters still fits');
  await tab(bob, /Phone/);
  await bob.setViewportSize({ width: 412, height: 400 });
  await bob.getByLabel('Domain to call').focus();
  await fits(bob, bob.getByLabel('Domain to call'), button(bob, 'Call'), button(bob, 'Message'));
  await bob.getByLabel('Domain to call').blur();
  await shot(bob, 'pocket-keyboard');

  step('held sideways, everything still fits');
  await bob.setViewportSize({ width: 844, height: 390 });
  await fits(bob, bob.getByLabel('Domain to call'), button(bob, 'Call'), button(bob, 'Message'), bob.getByRole('link', { name: 'People' }));
  await shot(bob, 'pocket-sideways');
  step('as a website: the same, and going back closes a card first');
  const carol = await person('carol', pixel);
  await signUp(carol, `carol-${run}.test`);
  await carol.getByLabel('Domain to call').fill(A);
  await button(carol, 'Add to book').first().tap();
  await carol.locator('.person').getByRole('button', { name: 'Add to book' }).tap();
  await carol.locator('.person').waitFor({ state: 'detached' });
  await tab(carol, /People/);
  await carol.locator('.listing').tap();
  await carol.locator('.person').waitFor();
  await carol.keyboard.press('Escape'); // What Chrome makes of it on a computer.
  await carol.locator('.person').waitFor({ state: 'detached' });
  await carol.waitForFunction((c) => document.querySelector<HTMLMetaElement>('meta[name=theme-color]')!.content === c, PAPER);
  await shot(carol, 'web-people');

  step('a narrow window becomes a wide one in the middle of a call');
  await alice.locator(CALL).waitFor({ state: 'detached' });
  await alice.setViewportSize({ width: 500, height: 800 });
  await alice.locator('.pocket').waitFor();
  await shot(alice, 'web-narrow');
  await carol.locator('.listing').tap();
  await carol.locator('.person').getByRole('button', { name: 'Video call' }).tap();
  await button(alice, 'Answer').click();
  await alice.locator('.pocket .telephone.wide').waitFor();
  await carol.setViewportSize({ width: 844, height: 390 });
  await fits(carol, button(carol, 'Mute'), button(carol, 'Hang up'));
  await shot(carol, 'web-sideways-video');
  await button(alice, 'Stop camera').click();
  await carol.locator('.telephone.live:not(.video)').waitFor();
  await fits(carol, button(carol, 'Mute'), button(carol, 'Message'), button(carol, 'Hang up'), carol.locator('.call-status').first());
  await shot(carol, 'web-sideways-voice');
  await alice.setViewportSize({ width: 1280, height: 800 });
  await alice.locator('.desk .telephone.wide').waitFor();
  await alice.waitForFunction(() => (document.querySelector('.remote') as HTMLVideoElement).videoWidth > 0);
  await shot(alice, 'web-wide');
  await button(alice, 'Hang up').click();
  await carol.locator(CALL).waitFor({ state: 'detached' });
  assert.deepEqual(errors, [], `errors in the browser console at ${url}`);
} finally {
  await finish();
}
console.log('On a phone: all good.');
