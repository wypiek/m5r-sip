// Two real browsers sign up and call each other: npm run build && npm run e2e
import assert from 'node:assert/strict';
import type { Page } from 'playwright';
import { CALL, button, hears, run, shot, silent, start, step, untouched } from './setup.ts';

const status = (page: Page) => page.locator('.call-status').first();
const tab = (page: Page, name: string) => page.locator('.tabs').getByRole('link', { name });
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
  // What everyone in this browser sees, since the cause may be at the other end.
  for (const p of page.context().browser()!.contexts().flatMap((c) => c.pages())) {
    console.log(p === page ? 'waiting side:' : 'other side:', await p.evaluate(async () => {
      const pc = (window as any).pcs.at(-1) as RTCPeerConnection;
      const stats: string[] = [];
      (await pc.getStats()).forEach((s) => /-rtp$|media-source|candidate-pair|^transport/.test(s.type) && stats.push(JSON.stringify(s)));
      return [pc.signalingState, pc.connectionState, pc.iceConnectionState, ...pc.getTransceivers().map((t) => `${t.direction} ${t.currentDirection} ${t.sender.track?.readyState} muted=${t.sender.track?.muted}`), ...stats].join('\n');
    }));
  }
  assert.fail(`no ${kind} arriving`);
}

const { person, signUp, finish, errors } = await start();
try {
  const [A, B] = [`call.alice-${run}.test`, `bob-${run}.test`];
  const [alice, bob] = await Promise.all([person('alice'), person('bob')]);

  step('sign up with a DNS record');
  await signUp(alice, A);
  await signUp(bob, B);

  step('video call: ring, answer, picture and sound both ways');
  await alice.getByLabel('Domain to call').fill(B);
  await shot(alice, 'home-empty');
  await tab(bob, 'Settings').click(); // Must not be in the way of the call.
  await button(alice, 'Video call').click();
  await status(alice).getByText('Ringing').waitFor();
  await bob.getByText('Incoming video call').waitFor();
  await Promise.all([hears(alice), hears(bob)]); // the ringing tone, and the ringtone
  await shot(bob, 'incoming');
  await button(bob, 'Answer').click();
  await Promise.all([talking(alice), talking(bob)]);
  await Promise.all([flowing(alice, 'audio'), flowing(alice, 'frames'), flowing(bob, 'audio'), flowing(bob, 'frames')]);
  const { path } = await received(alice);
  console.log(`  media path: ${path}`);
  await Promise.all([silent(alice), silent(bob)]);
  if (process.env.RELAY) assert.equal(path, 'relay/relay');
  await shot(alice, 'video');

  step('safety codes match, and the microphone can be changed');
  const codes = [];
  for (const p of [alice, bob]) {
    await button(p, 'Options').click();
    await p.locator('.code').getByText(/^(\d{5} ?){6}$/).waitFor();
    codes.push(await p.locator('.code').textContent());
  }
  assert.equal(codes[0], codes[1]);
  await shot(alice, 'options');
  await alice.getByLabel('Microphone').selectOption({ index: 1 });
  await flowing(bob, 'audio');
  await alice.getByLabel('Camera').selectOption({ index: 1 });
  await flowing(bob, 'frames');
  for (const p of [alice, bob]) await p.locator('.panel', { hasText: 'Safety code' }).getByRole('button', { name: 'Close' }).click();

  step('camera off and on again');
  await button(alice, 'Stop camera').click();
  await bob.locator('.telephone.video').waitFor({ state: 'detached' });
  await flowing(bob, 'audio');
  await shot(bob, 'voice');
  await button(alice, 'Start camera').click();
  await bob.locator('.telephone.video').waitFor();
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
  await bob.locator('.telephone.video').waitFor({ state: 'detached' });

  step('hang up, and it is in both histories');
  await button(bob, 'Hang up').click();
  await Promise.all([alice, bob].map((p) => p.locator(CALL).waitFor({ state: 'detached' })));
  await tab(alice, 'Calls').click();
  await alice.locator('.listing', { hasText: B }).waitFor();
  assert.equal(await alice.evaluate(() => (window as any).pcs.at(-1).connectionState), 'closed');

  step('save a contact and call back from it; decline');
  await tab(bob, 'Calls').click();
  await bob.locator('.listing').first().click();
  await bob.getByLabel(`Name for ${A}`).fill('Alice');
  await button(bob, 'Add to book').click();
  await tab(bob, 'People').click();
  await bob.locator('.listing', { hasText: 'Alice' }).waitFor();
  await shot(bob, 'home');
  await bob.locator('.listing', { hasText: 'Alice' }).dblclick();
  await alice.getByText('Incoming call').waitFor();
  await button(alice, 'Decline').click();
  await bob.getByText('Declined').first().waitFor();
  await shot(bob, 'declined');
  await button(bob, 'Close').click();

  step('the right button opens a menu; writing during a call');
  const alices = bob.locator('.listing', { hasText: 'Alice' });
  await alices.click({ button: 'right' });
  await bob.getByRole('menuitem', { name: 'Block' }).waitFor();
  await shot(bob, 'menu');
  await bob.keyboard.press('Escape');
  await bob.locator('.menu').waitFor({ state: 'detached' });
  await alices.click({ button: 'right' });
  await bob.getByRole('heading', { name: 'People' }).click(); // Clicking elsewhere closes it.
  await bob.locator('.menu').waitFor({ state: 'detached' });
  await alices.click({ button: 'right' });
  await bob.keyboard.press('ArrowDown');
  await bob.keyboard.press('ArrowUp');
  await bob.keyboard.press('Enter');
  await button(alice, 'Answer').click();
  await talking(bob);
  await button(bob, 'Message').click();
  await bob.getByRole('textbox', { name: 'Message' }).fill('m is not for mute here');
  await shot(bob, 'call-and-chat');
  await button(bob, 'Mute').waitFor();
  await button(bob, 'Hang up').click();
  await alice.locator(CALL).waitFor({ state: 'detached' });

  step('add a second device with a code; it rings too');
  await tab(bob, 'Settings').click();
  await button(bob, 'Add a device').click();
  const code = await bob.locator('.code').textContent();
  await shot(bob, 'settings');
  await button(bob, 'Close').click();
  const phone = await person('phone', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await button(phone, 'I have a sign-in code').click();
  await phone.getByLabel('Sign-in code').fill(code!);
  await button(phone, 'Sign in').click();
  await phone.getByText('can be called').waitFor();
  await shot(phone, 'phone-home');
  await alice.getByLabel('Domain to call').fill(B);
  await alice.keyboard.press('Enter');
  await Promise.all([bob, phone].map((p) => p.getByText('Incoming call').waitFor()));
  await shot(phone, 'phone-incoming');
  await Promise.all([bob, phone].map(hears));
  await button(phone, 'Answer').click();
  await bob.locator(CALL).waitFor({ state: 'detached' });
  await Promise.all([talking(alice), talking(phone)]);
  await Promise.all([flowing(alice, 'audio'), flowing(phone, 'audio')]);
  await shot(phone, 'phone-voice');

  step('a page nobody clicked yet starts ringing on the first click');
  await button(alice, 'Hang up').click();
  await phone.locator(CALL).waitFor({ state: 'detached' });
  const fresh = await bob.context().newPage();
  await fresh.goto(bob.url());
  await bob.close();
  const { look, until } = await untouched(fresh);
  await until("!!document.querySelector('.hint')");
  assert.equal(await look("getComputedStyle(document.querySelector('.hint')).position + getComputedStyle(document.querySelector('.hint')).pointerEvents"), 'fixednone', 'moves nothing when it goes away');
  await alice.locator('.listing', { hasText: B }).first().dblclick();
  await until("document.body.innerText.includes('Incoming call')");
  for (let i = 0; i < 8; i++) {
    assert.ok((await look<number>('loudness()')) < 0.001, 'the browser keeps it quiet');
    await alice.waitForTimeout(100);
  }
  await fresh.mouse.click(300, 300);
  await hears(fresh);
  assert.equal(await fresh.locator('.hint').count(), 0);
  await button(phone, 'Answer').click();
  await Promise.all([talking(alice), talking(phone)]);

  step('closing the tab ends the call');
  await phone.close();
  await alice.locator(CALL).waitFor({ state: 'detached', timeout: 5000 });

  step('calling someone who is not on M5R');
  await alice.getByLabel('Domain to call').fill('nobody.test');
  await alice.keyboard.press('Enter');
  await alice.getByText('Not on M5R yet').waitFor();
  assert.deepEqual(errors, [], 'errors in the browser console');
} finally {
  await finish();
}
console.log('Calls: all good.');
