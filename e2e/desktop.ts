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
import { button, hears, listenIn, run, shot, start, step } from './setup.ts';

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
  const visible = () => electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isVisible());
  const close = () => electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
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

  step('a call brings the closed window back, ringing');
  await close();
  await until('window hidden', async () => !(await visible()));
  assert.match((await notes())[0]!, /still running/);
  await alice.getByLabel('Domain to call').fill(B);
  await button(alice, 'Video call').click();
  await until('window shown', visible);
  await hears(bob);
  assert.match((await notes())[1]!, new RegExp(`${A} is calling\\|Video call`));
  await shot(bob, 'app-incoming');
  await button(bob, 'Answer').click();
  for (const p of [alice, bob]) await p.waitForFunction(() => (document.querySelector('.remote') as HTMLVideoElement | null)?.videoWidth! > 0);
  assert.equal(await electron.evaluate(({ powerSaveBlocker }) => powerSaveBlocker.isStarted(0)), true);
  await button(alice, 'Hang up').click();
  await bob.locator('.call-screen').waitFor({ state: 'detached' });
  assert.equal(await visible(), true, 'someone used it, so it stays');

  step('an unanswered call goes away again');
  await close();
  await until('window hidden', async () => !(await visible()));
  await button(alice, 'Call').click();
  await until('window shown', visible);
  await button(alice, 'Cancel').click();
  await until('window hidden', async () => !(await visible()));

  step('a message notifies, and the notification opens the chat');
  await alice.locator('.call-screen').waitFor({ state: 'detached' });
  await button(alice, 'Message').first().click();
  await alice.getByLabel('Message', { exact: true }).fill('Look at https://example.com/x');
  await alice.keyboard.press('Enter');
  await until('notified', async () => (await notes()).at(-1) === `${A}|Look at https://example.com/x`);
  await electron.evaluate(() => (globalThis as any).notes.at(-1).emit('click'));
  await bob.locator('.bubble a').click();
  assert.equal(await visible(), true);
  assert.deepEqual(await electron.evaluate(() => (globalThis as any).opened), ['https://example.com/x']);
  assert.equal(electron.windows().length, 1);

  step('opening an m5r: link reaches the running app');
  const second = spawn(executablePath, [...args, 'm5r://carol.example'], { stdio: 'ignore' });
  await new Promise((r) => second.once('exit', r));
  await bob.waitForFunction(() => (document.querySelector('[aria-label="Domain to call"]') as HTMLInputElement | null)?.value === 'carol.example');
  await shot(bob, 'app-home');

  step('it can start with the computer');
  await button(bob, 'Settings').click();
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
