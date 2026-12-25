// The desktop app, with someone in a browser at the other end:
//   npm run build && npm ci --prefix apps/desktop && npm run e2e:desktop
// Without a screen, put xvfb-run in front.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron } from 'playwright';
import { CALL, button, hears, listenIn, run, shot, start, step } from './setup.ts';

const { person, signUp, finish, errors, url } = await start();
const appDir = join(import.meta.dirname, '../apps/desktop');
const executablePath = createRequire(join(appDir, 'package.json'))('electron') as unknown as string;
const data = mkdtempSync(join(tmpdir(), 'm5r-desktop-'));
writeFileSync(join(data, 'm5r.json'), JSON.stringify({ server: 'http://localhost:9' }));
const args = [appDir, `--user-data-dir=${data}`, '--no-sandbox', '--use-fake-device-for-media-stream'];
const electron = await _electron.launch({ executablePath, args });
try {
  const [A, B] = [`alice-${run}.test`, `bob-${run}.test`];
  // Write down what the app shows and opens instead of bothering the desktop.
  await electron.evaluate(({ Notification, shell, systemPreferences }) => {
    const g = globalThis as any;
    g.notes = [];
    g.opened = [];
    Notification.isSupported = () => true;
    Notification.prototype.show = function () { g.notes.push(this); };
    systemPreferences.askForMediaAccess = async () => true; // macOS would ask, and nobody is there to answer.
    shell.openExternal = async (u: string) => void g.opened.push(u);
  });
  const notes = () => electron.evaluate(() => (globalThis as any).notes.map((n: any) => `${n.title}|${n.body}`) as string[]);
  const isVisible = (title: RegExp) => electron.evaluate(({ BrowserWindow }, t) => BrowserWindow.getAllWindows().some((w: any) => new RegExp(t).test(w.webContents.getURL()) && w.isVisible()), title.source);
  const visible = () => isVisible(/^http/);
  const cardVisible = () => isVisible(/card\.html$/);
  const close = () => electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w: any) => w.webContents.getURL().startsWith('http'))!.close());
  const phase = (p: string) => bob.locator(`.telephone[data-phase=${p}]`).waitFor();
  const until = async (what: string, test: () => Promise<boolean>) => {
    for (let i = 0; i < 80; i++) {
      if (await test()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.fail(`never happened: ${what}`);
  };
  await electron.context().addInitScript(listenIn, false);

  step('an unreachable server leads to the settings, which check the new one');
  const bob = await electron.firstWindow();
  bob.on('pageerror', (e) => errors.push(`app: ${e.message}`));
  await bob.getByText("Can't reach localhost:9").waitFor();
  await shot(bob, 'app-setup');
  await bob.getByLabel('M5R server').fill('localhost:10');
  await button(bob, 'Save').click();
  await bob.getByText('There is no M5R server at localhost:10').waitFor();
  await bob.getByLabel('M5R server').fill(url);
  await button(bob, 'Save').click();
  await signUp(bob, B);
  const alice = await person('alice');
  await signUp(alice, A);
  assert.equal(await bob.evaluate(() => 'require' in window || 'process' in window), false);

  step('with the window closed, a small card rings and can be answered');
  await close();
  await until('window hidden', async () => !(await visible()));
  assert.match((await notes())[0]!, /still running/);
  await alice.getByLabel('Domain to call').fill(B);
  await button(alice, 'Video call').click();
  await until('card shown', cardVisible);
  const findCard = () => electron.windows().find((w: any) => w.url().endsWith('card.html'));
  await until('card loaded', async () => !!findCard()); // Playwright hears of new windows a little later.
  const card = findCard()!;
  await card.getByText('Incoming video call').waitFor();
  assert.equal(await card.locator('h1').textContent(), A);
  await hears(bob);
  assert.equal(await visible(), false, 'only the card shows up');
  await shot(card, 'app-card-ringing');
  await button(card, 'Answer').click();
  await until('window shown for the picture', visible);
  for (const p of [alice, bob]) await p.waitForFunction(() => (document.querySelector('.remote') as HTMLVideoElement | null)?.videoWidth! > 0);
  assert.equal(await electron.evaluate(({ powerSaveBlocker }) => powerSaveBlocker.isStarted(0)), true);
  await shot(bob, 'app-video');
  await button(bob, 'Make smaller').click();
  await bob.getByRole('link', { name: 'Chats' }).click(); // The rest of the app stays usable.
  await bob.getByText('Choose a chat.').waitFor();
  await button(alice, 'Hang up').click();
  await phase('idle');
  await until('card gone', async () => !(await cardVisible()));
  assert.equal(await visible(), true, 'the window stays');

  step('a voice call can stay on the card');
  await close();
  await until('window hidden', async () => !(await visible()));
  await alice.locator(CALL).waitFor({ state: 'detached' });
  await button(alice, 'Call').click();
  await until('card shown', cardVisible);
  await button(card, 'Answer').click();
  await alice.locator('.telephone.live').waitFor();
  await card.getByText(/^0:0[1-9]$/).waitFor();
  await button(card, 'Mute').click();
  await button(card, 'Unmute').waitFor();
  await shot(card, 'app-card-live');
  assert.equal(await visible(), false);
  await button(card, 'Open').click();
  await until('window shown', visible);
  await button(bob, 'Unmute').click();
  await shot(bob, 'app-live');
  await button(bob, 'Hang up').click();
  await until('card gone', async () => !(await cardVisible()));

  step('an unanswered call goes away again');
  await close();
  await until('window hidden', async () => !(await visible()));
  await alice.locator(CALL).waitFor({ state: 'detached' });
  await button(alice, 'Call').click();
  await until('card shown', cardVisible);
  await button(alice, 'Cancel').click();
  await until('card gone', async () => !(await cardVisible()));
  assert.equal(await visible(), false);

  step('a message notifies, and the notification opens the chat');
  await alice.locator(CALL).waitFor({ state: 'detached' });
  await button(alice, 'Message').first().click();
  await alice.getByLabel('Message', { exact: true }).fill('Look at https://example.com/x');
  await alice.keyboard.press('Enter');
  await until('notified', async () => (await notes()).at(-1) === `${A}|Look at https://example.com/x`);
  await electron.evaluate(() => (globalThis as any).notes.at(-1).emit('click'));
  await bob.locator('.bubble a').click();
  assert.equal(await visible(), true);
  assert.deepEqual(await electron.evaluate(() => (globalThis as any).opened), ['https://example.com/x']);
  assert.equal(electron.windows().length, 2, 'only the app and its card');

  step('opening an m5r: link reaches the running app');
  const second = spawn(executablePath, [...args, 'm5r://carol.example'], { stdio: 'ignore' });
  await new Promise((r) => second.once('exit', r));
  await bob.waitForFunction(() => (document.querySelector('[aria-label="Domain to call"]') as HTMLInputElement | null)?.value === 'carol.example');

  step('typing anywhere dials, and people go into the book');
  await bob.getByRole('heading', { name: 'People' }).click();
  await bob.keyboard.type(A);
  assert.equal(await bob.getByLabel('Domain to call').inputValue(), A);
  await bob.getByLabel(`Name for ${A}`).fill('Alice');
  await button(bob, 'Add to book').click();
  const alicesLine = bob.locator('.listing', { hasText: 'Alice' });
  await alicesLine.waitFor();
  await shot(bob, 'app-people');

  step('the right button opens a real menu');
  await electron.evaluate(({ Menu }) => {
    Menu.prototype.popup = function (options: any) {
      (globalThis as any).menu = this.items.map((i: any) => i.label);
      (this.items.find((i: any) => i.label === 'Message') as any).click();
      options.callback();
    };
  });
  await alicesLine.click({ button: 'right' });
  await bob.locator('.conversation').getByRole('heading', { name: 'Alice' }).waitFor();
  assert.ok((await electron.evaluate(() => (globalThis as any).menu)).includes('Remove from book'));
  await electron.evaluate(({ Menu }) => Menu.getApplicationMenu()!.items.flatMap((i: any) => i.submenu?.items ?? []).find((i: any) => i.label === 'Calls')!.click());
  await bob.getByRole('heading', { name: 'Calls' }).waitFor();
  await bob.locator('.listing', { hasText: 'Alice' }).first().waitFor();
  await shot(bob, 'app-calls');

  step('it can start with the computer');
  await bob.getByRole('link', { name: 'Settings' }).click();
  await bob.getByText(/^M5R app on /).waitFor();
  await button(bob, 'App settings').click();
  await bob.getByLabel(/Start M5R when/).check();
  await button(bob, 'Save').click();
  await bob.getByText('can be called').waitFor(); // still signed in
  assert.deepEqual(errors, [], 'errors in the browser console');
} finally {
  await electron.evaluate(({ app }) => app.exit()).catch(() => {});
  await finish();
}
console.log('Desktop app: all good.');
