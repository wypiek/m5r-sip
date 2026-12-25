// Names and pictures, voice messages, and the secretary: npm run build && npm run e2e
import assert from 'node:assert/strict';
import type { Page } from 'playwright';
import { ADMIN, CALL, SUPPORT, button, hears, run, shot, silent, start, step } from './setup.ts';

const status = (page: Page) => page.locator('.call-status').first();
const says = (page: Page, text: string | RegExp) => status(page).getByText(text).waitFor({ timeout: 15_000 });
const tab = (page: Page, name: string) => page.locator('.tabs').getByRole('link', { name });
const talking = (page: Page) => says(page, /^\d+:\d\d$/);
const option = (page: Page, name: string) => page.locator('.desk-menu').getByRole('button', { name });
const free = (...pages: Page[]) => Promise.all(pages.map((p) => p.locator(CALL).waitFor({ state: 'detached', timeout: 15_000 })));
const call = async (page: Page, domain: string) => {
  await tab(page, page === alice ? 'Phone' : 'People').click();
  await page.getByLabel('Domain to call').fill(domain);
  await button(page, 'Call').click();
};

const { person, signUp, finish, errors } = await start();
const A = `alice-${run}.test`;
const [alice, boss] = await Promise.all([person('alice', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }), person('boss')]);
try {
  step('a name and a picture, which others see');
  await signUp(alice, A);
  await signUp(boss, ADMIN);
  await alice.getByRole('link', { name: 'Settings' }).click();
  await alice.getByLabel('Display name').fill('Alice Liddell');
  await button(alice, 'Save').click();
  const picture = await alice.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 900;
    canvas.height = 600;
    const paint = canvas.getContext('2d')!;
    const sky = paint.createLinearGradient(0, 0, 0, 600);
    sky.addColorStop(0, '#f2a65a');
    sky.addColorStop(1, '#5b3a70');
    paint.fillStyle = sky;
    paint.fillRect(0, 0, 900, 600);
    paint.fillStyle = '#ffe9c9';
    paint.arc(450, 330, 130, 0, 7);
    paint.fill();
    return canvas.toDataURL('image/png').split(',')[1]!;
  });
  await alice.getByLabel('Profile picture').setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: Buffer.from(picture, 'base64') });
  await alice.locator('.profile-photo img').waitFor();
  await shot(alice, 'profile');
  await button(alice, 'Back').click();
  await boss.getByLabel('Domain to call').fill(A);
  await boss.locator('.telephone .who').getByText('Alice Liddell').waitFor();
  await button(boss, 'Add to book').click();
  await boss.locator('.listing', { hasText: 'Alice Liddell' }).locator('img').waitFor();
  await shot(boss, 'profile-book');

  step('nobody there: the secretary says so');
  await call(boss, SUPPORT); // Boss is the only one on staff.
  await says(boss, 'Support desk');
  await option(boss, 'Turn my support calls off').click();
  await option(boss, 'Turn my support calls on').waitFor();
  await shot(boss, 'desk-staff');
  await button(boss, 'Hang up').click();
  await free(boss);
  await call(alice, SUPPORT);
  await says(alice, 'Choose with the keypad');
  await hears(alice);
  await shot(alice, 'desk-caller');
  await option(alice, 'Call available staff member').click();
  await says(alice, 'Nobody is available');
  await button(alice, '3').click(); // On the keypad.
  await free(alice);

  step('a caller on hold is picked up from the support desk, with the keyboard');
  await call(boss, SUPPORT);
  await option(boss, 'Call someone back (1)').waitFor();
  await call(alice, SUPPORT);
  await says(alice, 'Choose with the keypad');
  await option(alice, 'Call available staff member').click();
  await says(alice, 'On hold');
  await option(boss, 'Callers on hold (1)').waitFor();
  await boss.keyboard.press('1');
  await option(boss, 'Talk to them').waitFor();
  await boss.locator('.telephone').getByText(A).first().waitFor();
  await shot(boss, 'desk-holding');
  await boss.keyboard.press('1');
  await Promise.all([talking(alice), talking(boss)]);
  await boss.waitForTimeout(300); // The beep of the key itself.
  await Promise.all([silent(alice), silent(boss)]);
  await alice.locator('.telephone').getByText(SUPPORT).first().waitFor();
  await button(alice, 'Hang up').click();
  await free(alice, boss);

  step('put through to staff');
  await call(boss, SUPPORT);
  await option(boss, 'Turn my support calls on').click();
  await option(boss, 'Exit').click();
  await free(boss);
  await call(alice, SUPPORT);
  await option(alice, 'Call available staff member').click();
  await says(alice, 'Calling a staff member');
  await says(boss, 'Support call');
  await hears(boss);
  await shot(boss, 'support-call');
  await shot(alice, 'desk-calling');
  await button(boss, 'Answer').click();
  await Promise.all([talking(alice), talking(boss)]);
  await button(boss, 'Hang up').click();
  await free(alice, boss);

  step('a message for support arrives in Chats, and can be played');
  await call(alice, SUPPORT);
  await option(alice, 'Leave a voice message').click();
  await says(alice, /^Recording/);
  await alice.waitForTimeout(2200);
  await shot(alice, 'recording');
  await button(alice, 'Send').click();
  await says(alice, 'Message sent');
  await free(alice);
  await tab(boss, 'Chats').click();
  await boss.getByRole('link', { name: SUPPORT }).click();
  await boss.getByText(`${A} left a voice message for support`).first().waitFor();
  await boss.locator('.no-composer').waitFor();
  await button(boss, 'Play voice message').click();
  await button(boss, 'Pause').waitFor();
  await boss.waitForFunction(() => document.querySelector('audio')!.currentTime > 0.5);
  await shot(boss, 'voice-message');

  step('staff call back from the support domain');
  await call(boss, SUPPORT);
  await option(boss, 'Call someone back').click();
  await option(boss, 'Call them').click();
  await alice.getByText('Incoming call').waitFor();
  await alice.locator('.telephone .who').getByText('M5R support').waitFor();
  await shot(alice, 'called-back');
  await button(alice, 'Answer').click();
  await Promise.all([talking(alice), talking(boss)]);
  await button(alice, 'Hang up').click();
  await free(alice, boss);

  step('a message for someone who did not answer');
  await call(alice, ADMIN);
  await button(boss, 'Decline').click();
  await button(alice, 'Leave a voice message').click();
  await says(alice, /^Recording/);
  await alice.waitForTimeout(1200);
  await button(alice, 'Send').click();
  await says(alice, 'Message sent');
  await tab(boss, 'Chats').click();
  await boss.locator('.chat-last', { hasText: /Voice message \(0:0\d\)/ }).waitFor();
  await shot(boss, 'voicemail');
  await free(alice);

  step('and one that is thrown away');
  await call(alice, ADMIN);
  await button(boss, 'Decline').click();
  await button(alice, 'Leave a voice message').click();
  await says(alice, /^Recording/);
  await button(alice, "Don't send").click();
  await free(alice);

  step('who is on staff');
  await boss.getByRole('link', { name: 'Admin' }).click();
  await boss.getByLabel('Domain to add to staff').fill(A);
  await button(boss, 'Add to staff').click();
  await boss.locator('.admin li', { hasText: A }).getByRole('button', { name: 'Remove' }).waitFor();
  await shot(boss, 'admin-support');
  assert.deepEqual(errors, [], 'errors in the browser console');
} catch (err) {
  await Promise.all([shot(alice, 'failed-alice'), shot(boss, 'failed-boss')]);
  throw err;
} finally {
  await finish();
}
console.log('Support: all good.');
