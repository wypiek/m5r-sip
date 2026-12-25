// The Android app on a phone or emulator connected through adb, with someone
// in a browser at the other end:
//   npm run build && (cd apps/android && ./gradlew assembleDebug) && npm run e2e:android
// This wipes M5R from that phone first.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Browser, chromium, type Page } from 'playwright';
import { CALL, button, run, start, step } from './setup.ts';

const PKG = 'uk.m5r.app';
const APK = join(import.meta.dirname, '../apps/android/app/build/outputs/apk/debug/app-debug.apk');
const { SHOTS } = process.env;
/** Emulators drop off adb now and then, and are back a moment later. */
let onReturn = () => {};
function adbRaw(args: string[], input?: string, tries = 3): Buffer {
  try {
    return execFileSync('adb', args, { input, maxBuffer: 64 * 1024 * 1024, stdio: 'pipe' });
  } catch (err) {
    const { status, stdout, stderr } = err as { status: number; stdout?: Buffer; stderr?: Buffer };
    // A command cut off half way ends with 255 and not a word.
    const lost = /device offline|error: closed|no devices/.test(String(stderr)) || (status === 255 && !stdout?.length && !stderr?.length);
    if (tries <= 1 || !lost) throw err;
    console.log('  (lost the phone, waiting for it)');
    execFileSync('adb', ['wait-for-device'], { timeout: 30_000 });
    onReturn();
    return adbRaw(args, input, tries - 1);
  }
}
const adb = (...args: string[]) => adbRaw(args).toString();
const sh = (command: string) => adb('shell', command);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const photo = (name: string) => {
  if (SHOTS) writeFileSync(join(SHOTS, `android-${name}.png`), adbRaw(['exec-out', 'screencap', '-p']));
};
async function until<T>(what: string, look: () => T | Promise<T>, tries = 40): Promise<NonNullable<T>> {
  for (let i = 0; i < tries; i++) {
    const found = await look();
    if (found) return found;
    await wait(500);
  }
  photo('failed');
  return assert.fail(`never happened: ${what}`);
}

/** The colours of the very top and bottom of the phone's screen, which the app paints itself. */
async function bars(top: string, bottom: string) {
  let seen = '';
  for (let i = 0; i < 8; i++) {
    const raw = adbRaw(['exec-out', 'screencap']); // Width, height, format and colour space, then the pixels.
    const [w, h] = [raw.readUInt32LE(0), raw.readUInt32LE(4)];
    const at = (y: number) => `#${raw.subarray(16 + (y * w + 8) * 4).subarray(0, 3).toString('hex')}`;
    seen = `${at(Math.round(h / 100))} ${at(h - Math.round(h / 100))}`;
    if (seen === `${top} ${bottom}`) return;
    await wait(300);
  }
  photo('failed');
  console.log(sh('dumpsys window | grep -E "mCurrentFocus|mFocusedApp" || true'));
  assert.fail(`the bars are ${seen}, not ${top} ${bottom}`);
}

/** Titles and texts of our notifications. */
const notes = () => {
  const ours = sh('dumpsys notification --noredact').split('NotificationRecord(').slice(1).filter((r) => r.includes(`pkg=${PKG}`));
  return ours.map((r) => ['title', 'text'].map((k) => new RegExp(`android\\.${k}=\\w+ \\((.*)\\)`).exec(r)?.[1] ?? '').join('|'));
};
const noted = (text: string) => until(`notification "${text}"`, () => notes().some((n) => n.includes(text)));
const gone = (text: string) => until(`no notification "${text}"`, () => !notes().some((n) => n.includes(text)));

/** Where on the phone's screen this text is. */
async function onScreen(text: string) {
  const bounds = await until(`"${text}" on the screen`, () => {
    try {
      sh('uiautomator dump --windows /sdcard/ui.xml'); // Notifications pop up in a window of their own.
    } catch {
      return null; // The screen was still moving.
    }
    const node = sh('cat /sdcard/ui.xml').match(/<node[^>]*>/g)?.find((n) => new RegExp(`(text|content-desc)="${text}"`, 'i').test(n));
    return node ? /\[(\d+),(\d+)\]\[(\d+),(\d+)\]/.exec(node) : null;
  }, 15);
  const [x1, y1, x2, y2] = bounds.slice(1).map(Number) as [number, number, number, number];
  return `${(x1 + x2) >> 1} ${(y1 + y2) >> 1}`;
}
const tap = async (text: string) => sh(`input tap ${await onScreen(text)}`);
const shade = (open: boolean) => sh(`cmd statusbar ${open ? 'expand-notifications' : 'collapse'}`);
const onTop = () => /ResumedActivity.*uk\.m5r\.app/.test(sh('dumpsys activity activities'));
/** What Android lets the service use right now, as a bit mask. */
const serviceTypes = () => parseInt(/isForeground=true.*types=(?:0x)?([0-9a-f]+)/i.exec(sh(`dumpsys activity services ${PKG}`))?.[1] ?? '0', 16);

const received = (page: Page, kind: 'audio' | 'video') => page.evaluate(async (k) => {
  const pc = ((window as any).pcs as RTCPeerConnection[]).at(-1)!;
  let n = 0;
  (await pc.getStats()).forEach((s) => { if (s.type === 'inbound-rtp' && s.kind === k) n = s.packetsReceived; });
  return n;
}, kind);
async function flowing(page: Page, kind: 'audio' | 'video') {
  const before = await received(page, kind);
  await until(`${kind} arriving`, async () => (await received(page, kind)) > before + 20);
}

const { person, signUp, finish, errors, url } = await start();
assert.equal(adb('get-state').trim(), 'device', 'no phone connected');
let inApp: Browser | undefined;
try {
  const [A, B] = [`alice-${run}.test`, `bob-${run}.test`];
  try {
    adb('uninstall', PKG);
  } catch {
    // It was not there.
  }
  adb('install', '-g', APK);
  // Slow emulators complain about their own launcher, in a window that covers and dims M5R.
  sh('settings put global hide_error_dialogs 1');
  sh('am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS || true');
  // Through localhost, which counts as secure, so the page may use the microphone.
  const { port } = new URL(url);
  adb('reverse', `tcp:${port}`, `tcp:${port}`);
  onReturn = () => void execFileSync('adb', ['reverse', `tcp:${port}`, `tcp:${port}`]); // Forgotten when the connection drops.
  const prefs = `<?xml version="1.0" encoding="utf-8" standalone="yes" ?><map><string name="server">${url}</string><boolean name="askedForBattery" value="true" /></map>`;
  adbRaw(['shell', `run-as ${PKG} sh -c 'mkdir -p shared_prefs && cat > shared_prefs/m5r.xml'`], prefs);
  sh(`dumpsys deviceidle whitelist +${PKG}`);
  /**
   * The page inside the app. Not through Playwright's own Android support: that
   * makes pages believe they are always on screen, and what M5R does while
   * nobody is looking is most of what there is to test here.
   */
  const page = async () => {
    await inApp?.close();
    const pid = await until('app running', () => sh(`pidof ${PKG} || true`).trim());
    const port = adb('forward', 'tcp:0', `localabstract:webview_devtools_remote_${pid}`).trim();
    await until('page in the app', () => fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).then((l) => l.some((t: { url: string }) => t.url.startsWith(url)), () => false));
    const options = { noDefaults: true, isWebView: true }; // The second is missing from Playwright's types.
    inApp = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, options);
    return until('page in the app', () => inApp!.contexts()[0]?.pages().find((p) => p.url().startsWith(url)));
  };
  const launch = () => sh(`am start -n ${PKG}/.MainActivity`);

  step('sign up in the app');
  launch();
  let bob = await page();
  /** Leave the app, and wait until the server knows that nobody is looking any more. */
  const home = async () => {
    sh('input keyevent KEYCODE_HOME');
    await until('app in the background', () => bob.evaluate(() => document.hidden));
    await wait(500);
  };
  bob.on('pageerror', (e) => errors.push(`app: ${e.message}`));
  await signUp(bob, B);
  const alice = await person('alice');
  await signUp(alice, A);
  await noted('Ready for calls');
  await bars('#0b0d08', '#0b0d08');
  photo('home');

  step('add someone to the book, and find the way back');
  await bob.getByLabel('Domain to call').fill(A);
  await button(bob, 'Add to book').click();
  await bob.getByLabel(`Name for ${A}`).fill('Alice');
  await bob.locator('.person').getByRole('button', { name: 'Add to book' }).click();
  await bob.locator('.person').waitFor({ state: 'detached' });
  const goBack = () => sh('input keyevent KEYCODE_BACK');
  const at = (path: string) => until(`page ${path}`, () => new URL(bob.url()).pathname === path);
  await bob.locator('.tabs').getByRole('link', { name: 'People' }).click();
  await bob.locator('.listing', { hasText: 'Alice' }).waitFor();
  await wait(1000);
  photo('people');
  await bob.locator('.listing', { hasText: 'Alice' }).click();
  await bob.locator('.person').waitFor();
  await wait(1000);
  photo('person');
  goBack();
  await bob.locator('.person').waitFor({ state: 'detached' });
  await at('/people');
  goBack();
  await at('/');
  assert.ok(onTop());
  goBack();
  await until('app in the background', () => bob.evaluate(() => document.hidden));

  step('a call rings in the background, and is answered from the notification');
  await home();
  await alice.getByLabel('Domain to call').fill(B);
  await button(alice, 'Call').click();
  await noted('Incoming call');
  await wait(1000);
  photo('ringing');
  await onScreen('Decline'); // Pops up by itself.
  await tap('Answer');
  await alice.locator('.telephone.live').waitFor();
  await flowing(alice, 'audio');
  await gone('Incoming call');
  await until('app on screen', onTop);
  await wait(500);
  await bars('#0d5f3c', '#0d5f3c');
  photo('call');

  step('the microphone keeps working with the app in the background');
  await home();
  await noted('In a call');
  assert.ok(serviceTypes() & 0x80, 'the service holds the microphone');
  await wait(3000);
  await flowing(alice, 'audio');
  shade(true);
  await tap('Hang up');
  await alice.locator('.telephone.live').waitFor({ state: 'detached' });
  shade(false);
  await until('microphone let go', () => !(serviceTypes() & 0x80));

  step('video call, with the loudspeaker on');
  launch();
  await alice.locator(CALL).waitFor({ state: 'detached' });
  await button(alice, 'Video call').click();
  await button(bob, 'Answer').click();
  await flowing(alice, 'video');
  const speaker = (on: boolean) => bob.locator(`[aria-pressed=${on}]`, { hasText: 'Speaker' }).waitFor();
  await speaker(true);
  await wait(1000);
  photo('video');
  await button(bob, 'Speaker').click();
  await speaker(false);
  await button(alice, 'Hang up').click();
  await bob.locator(CALL).waitFor({ state: 'detached' });

  step('messages notify, and the notification opens the chat');
  await home();
  await alice.locator(CALL).waitFor({ state: 'detached' });
  await button(alice, 'Message').first().click();
  await alice.getByLabel('Message', { exact: true }).fill('Are you there?');
  await alice.keyboard.press('Enter');
  await noted('Are you there?');
  photo('message');
  shade(true);
  await tap('Are you there\\?');
  await bob.locator('.bubble', { hasText: 'Are you there?' }).waitFor();
  await gone('Are you there?');
  photo('chat');

  step('swiped away and locked: it still rings, and lights up the phone');
  const stack = /taskId=(\d+): uk\.m5r\.app/.exec(sh('am stack list'))?.[1] ?? /Task\{\S+ #(\d+)[^}]*uk\.m5r\.app/.exec(sh('dumpsys activity activities'))![1];
  sh(`am stack remove ${stack}`);
  await until('app closed', () => !onTop());
  await noted('Ready for calls');
  sh('input keyevent KEYCODE_SLEEP');
  await wait(1500);
  await alice.getByRole('link', { name: 'Calls' }).click();
  await alice.getByLabel('Domain to call').fill(B);
  await button(alice, 'Call').click();
  await noted('Incoming call');
  await until('screen on', () => /mWakefulness=Awake/.test(sh('dumpsys power')));
  await until('app on screen', onTop);
  bob = await page();
  await bob.getByText('Incoming call').waitFor();
  await bars('#ffc31f', '#ffc31f');
  photo('locked');
  await button(bob, 'Decline').click();
  await alice.locator('.call-status', { hasText: 'Declined' }).waitFor();
  await gone('Incoming call');

  step('declining from the notification, without opening the app');
  sh('wm dismiss-keyguard');
  await home();
  await alice.locator(CALL).waitFor({ state: 'detached' });
  await button(alice, 'Call').click();
  await noted('Incoming call');
  shade(true);
  await tap('Decline');
  await alice.locator('.call-status', { hasText: 'Declined' }).waitFor();

  step('a missed call is listed');
  shade(false);
  await alice.locator(CALL).waitFor({ state: 'detached' });
  await button(alice, 'Call').click();
  await noted('Incoming call');
  await button(alice, 'Cancel').click();
  await noted('Missed call');
  await gone('Incoming call');
  assert.deepEqual(errors, [], 'errors in the browser console');
} catch (err) {
  photo('failed');
  console.log(sh('cat /sdcard/ui.xml 2>/dev/null || true').replace(/<node[^>]*?text="([^"]*)"[^>]*?content-desc="([^"]*)"[^>]*>/g, ' $1|$2').replace(/<\/node>/g, '').slice(0, 3000));
  console.log(notes());
  console.log(sh(`logcat -d -t 3000 | grep -E 'M5R|AndroidRuntime|uk.m5r' | tail -60 || true`));
  throw err;
} finally {
  await inApp?.close();
  await finish();
}
console.log('Android app: all good.');
