// What the Android app shows, in a browser that pretends to be the app. The
// real thing is tested in android.ts, which needs a phone or an emulator.
import assert from 'node:assert/strict';
import { devices, type Page } from 'playwright';
import { button, run, shot as photo, start, step } from './setup.ts';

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
  await alice.locator('.call-screen.live').waitFor();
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
  assert.equal(await alice.locator('.call-screen.live').count(), 1);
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
  await alice.locator('.call-screen').waitFor({ state: 'detached' });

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
  for (const el of [bob.getByLabel('Domain to call'), button(bob, 'Call'), button(bob, 'Message')]) {
    const box = (await el.boundingBox())!;
    assert.ok(box.y >= 0 && box.y + box.height <= 400, 'cut off');
  }
  await shot(bob, 'pocket-keyboard');
  assert.deepEqual(errors, [], `errors in the browser console at ${url}`);
} finally {
  await finish();
}
console.log('Android screens: all good.');
