// Two real browsers sign up and call each other.
//
//   npm run build && npm run e2e
//
// By default this starts its own server. To test a running deployment instead,
// point that at our fake DNS and set:
//   M5R_URL    where to find it
//   DNS_PORT   port for the fake DNS server (listens on all interfaces)
// Also: RELAY=1 forces all media through TURN, SHOTS=dir saves screenshots.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { buildApp } from '../server/src/app.ts';
import { fakeDns } from '../server/test/helpers.ts';

const { M5R_URL, DNS_PORT, RELAY, SHOTS } = process.env;
const run = Date.now().toString(36);
const dns = await fakeDns(Number(DNS_PORT ?? 0), DNS_PORT ? '0.0.0.0' : '127.0.0.1');

let url = M5R_URL!;
let stop = async () => {};
if (!url) {
  // The port has to be known up front, because it is part of the origin the server checks.
  const { createServer } = await import('node:net');
  const probe = createServer().listen(0, '127.0.0.1');
  await new Promise((r) => probe.once('listening', r));
  const { port } = probe.address() as AddressInfo;
  await new Promise((r) => probe.close(r));
  url = `http://localhost:${port}`;
  const { app } = await buildApp({
    port, host: '127.0.0.1', publicOrigin: url, dbPath: join(mkdtempSync(join(tmpdir(), 'm5r-')), 'm5r.db'),
    webRoot: join(import.meta.dirname, '../web/dist'), dnsServers: [dns.address], turnUrls: [], turnSecret: '',
  });
  await app.listen({ port, host: '127.0.0.1' });
  stop = () => app.close();
}

const errors: string[] = [];
const step = (name: string) => console.log(`- ${name}`);

async function person(browser: Browser, name: string, options = {}) {
  const context = await browser.newContext({ permissions: ['camera', 'microphone'], ignoreHTTPSErrors: true, ...options });
  await context.addInitScript((relay) => {
    const Native = RTCPeerConnection;
    const all: RTCPeerConnection[] = ((window as any).pcs = []);
    (window as any).RTCPeerConnection = class extends Native {
      constructor(cfg: RTCConfiguration) {
        super(relay ? { ...cfg, iceTransportPolicy: 'relay' } : cfg);
        all.push(this);
      }
    };
  }, !!RELAY);
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  page.on('console', (m) => {
    // Being signed out (401) and switching the network off are part of the test.
    if (m.type() === 'error' && !/401|ERR_INTERNET_DISCONNECTED/.test(m.text())) errors.push(`${name}: ${m.text()}`);
  });
  await page.goto(url);
  return page;
}

async function signUp(page: Page, domain: string) {
  await page.getByLabel('Your domain').fill(domain);
  await shot(page, 'sign-in');
  await page.getByRole('button', { name: 'Use this domain' }).click();
  await page.getByRole('button', { name: 'Check now' }).click();
  await page.getByText('Not there yet').waitFor();
  await shot(page, 'record');
  const [, name, value] = await page.locator('.record dd').allTextContents();
  dns.txt.set(name!, [value!]);
  await page.getByRole('button', { name: 'Check now' }).click();
  await page.getByText('can be called').waitFor();
}

async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}

const status = (page: Page) => page.locator('.call-status').first();
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const talking = (page: Page) => status(page).getByText(/^\d+:\d\d$/).waitFor({ timeout: 20_000 });

async function received(page: Page) {
  return page.evaluate(async () => {
    const pc = (window as any).pcs.at(-1) as RTCPeerConnection;
    const out = { audio: 0, frames: 0, path: '' };
    const stats = await pc.getStats();
    stats.forEach((s) => {
      if (s.type === 'inbound-rtp' && s.kind === 'audio') out.audio = s.packetsReceived;
      if (s.type === 'inbound-rtp' && s.kind === 'video') out.frames = s.framesDecoded ?? 0;
      if (s.type === 'transport' && s.selectedCandidatePairId) {
        const pair = stats.get(s.selectedCandidatePairId);
        out.path = `${stats.get(pair.localCandidateId).candidateType}/${stats.get(pair.remoteCandidateId).candidateType}`;
      }
    });
    return out;
  });
}

/** Media is arriving right now, not just some time in the past. */
async function flowing(page: Page, kind: 'audio' | 'frames') {
  const from = (await received(page))[kind];
  for (let i = 0; i < 60; i++) {
    await page.waitForTimeout(150);
    if ((await received(page))[kind] > from + 5) return;
  }
  assert.fail(`no ${kind} arriving`);
}

const browser = await chromium.launch({
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
});
try {
  const [A, B] = [`call.alice-${run}.test`, `bob-${run}.test`];
  const [alice, bob] = await Promise.all([person(browser, 'alice'), person(browser, 'bob')]);

  step('sign up with a DNS record');
  await signUp(alice, A);
  await signUp(bob, B);

  step('video call: ring, answer, picture and sound both ways');
  await alice.getByLabel('Domain to call').fill(B);
  await shot(alice, 'home-empty');
  await button(alice, 'Video call').click();
  await status(alice).getByText('Ringing').waitFor();
  await bob.getByText('Incoming video call').waitFor();
  await shot(bob, 'incoming');
  await button(bob, 'Answer').click();
  await Promise.all([talking(alice), talking(bob)]);
  await Promise.all([flowing(alice, 'audio'), flowing(alice, 'frames'), flowing(bob, 'audio'), flowing(bob, 'frames')]);
  const { path } = await received(alice);
  console.log(`  media path: ${path}`);
  if (RELAY) assert.equal(path, 'relay/relay');
  await shot(alice, 'video');

  step('camera off and on again');
  await button(alice, 'Stop camera').click();
  await bob.locator('.call-screen.video').waitFor({ state: 'detached' });
  await flowing(bob, 'audio');
  await shot(bob, 'voice');
  await button(alice, 'Start camera').click();
  await bob.locator('.call-screen.video').waitFor();
  await flowing(bob, 'frames');

  step('both sides restart ICE at the same moment');
  await Promise.all([alice, bob].map((p) => p.evaluate(() => (window as any).pcs.at(-1).restartIce())));
  await alice.waitForTimeout(1000);
  await Promise.all([alice, bob].map((p) => p.waitForFunction(() => {
    const pc = (window as any).pcs.at(-1);
    return pc.signalingState === 'stable' && pc.connectionState === 'connected';
  })));
  await Promise.all([flowing(alice, 'frames'), flowing(bob, 'frames')]);

  step('the caller loses its connection to the server and gets it back');
  await alice.context().setOffline(true);
  await alice.waitForTimeout(2500);
  await alice.context().setOffline(false);
  await alice.waitForTimeout(2500);
  await Promise.all([talking(alice), talking(bob)]);
  await button(alice, 'Stop camera').click(); // proves signalling works again
  await bob.locator('.call-screen.video').waitFor({ state: 'detached' });

  step('hang up, and it is in both histories');
  await button(bob, 'Hang up').click();
  await Promise.all([alice, bob].map((p) => p.locator('.call-screen').waitFor({ state: 'detached' })));
  await alice.locator('.row-title', { hasText: B }).waitFor();
  assert.equal(await alice.evaluate(() => (window as any).pcs.at(-1).connectionState), 'closed');

  step('save a contact and call back from it; decline');
  await bob.locator('.row-main').first().click();
  await bob.getByLabel(`Name for ${A}`).fill('Alice');
  await button(bob, 'Add to contacts').click();
  await bob.locator('section', { hasText: 'Contacts' }).getByText('Alice').waitFor();
  await shot(bob, 'home');
  await bob.getByRole('button', { name: 'Call Alice' }).first().click();
  await alice.getByText('Incoming call').waitFor();
  await button(alice, 'Decline').click();
  await bob.getByText('Declined').first().waitFor();
  await shot(bob, 'declined');
  await button(bob, 'Close').click();

  step('add a second device with a code; it rings too');
  await button(bob, 'Settings').click();
  await button(bob, 'Add a device').click();
  const code = await bob.locator('.code').textContent();
  await shot(bob, 'settings');
  await button(bob, 'Close').click();
  const phone = await person(browser, 'phone', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await button(phone, 'I have a sign-in code').click();
  await phone.getByLabel('Sign-in code').fill(code!);
  await button(phone, 'Sign in').click();
  await phone.getByText('can be called').waitFor();
  await shot(phone, 'phone-home');
  await alice.getByLabel('Domain to call').fill(B);
  await alice.keyboard.press('Enter');
  await Promise.all([bob, phone].map((p) => p.getByText('Incoming call').waitFor()));
  await shot(phone, 'phone-incoming');
  await button(phone, 'Answer').click();
  await bob.locator('.call-screen').waitFor({ state: 'detached' });
  await Promise.all([talking(alice), talking(phone)]);
  await Promise.all([flowing(alice, 'audio'), flowing(phone, 'audio')]);
  await shot(phone, 'phone-voice');

  step('closing the tab ends the call');
  await phone.close();
  await alice.locator('.call-screen').waitFor({ state: 'detached', timeout: 5000 });

  step('calling someone who is not on M5R');
  await alice.getByLabel('Domain to call').fill('nobody.test');
  await alice.keyboard.press('Enter');
  await alice.getByText('Not on M5R yet').waitFor();

  assert.deepEqual(errors, [], 'errors in the browser console');
  console.log('All good.');
} finally {
  await browser.close();
  await stop();
  dns.close();
}
