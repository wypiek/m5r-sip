// Everything the browser tests share. By default each test starts its own
// server. To test a running deployment instead, point that at our fake DNS
// (DNS_SERVERS) and set:
//   M5R_URL    where to find it
//   DNS_PORT   port for the fake DNS server (listens on all interfaces)
// Also: RELAY=1 forces all media through TURN, SHOTS=dir saves screenshots,
// DARK=1 uses the dark theme.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type BrowserContextOptions, type Page } from 'playwright';
import { buildApp } from '../server/src/app.ts';
import { fakeDns } from '../server/test/helpers.ts';

const { M5R_URL, DNS_PORT, RELAY, SHOTS, DARK } = process.env;

export const ADMIN = 'admin.m5r.test';
export const SUPPORT = 'support.m5r.test';
export const run = Date.now().toString(36);
export const step = (name: string) => console.log(`- ${name}`);
export const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

/** Runs in every page before its own code. */
export function listenIn(relay: boolean) {
  const w = window as any;
  const Native = RTCPeerConnection;
  w.pcs = [];
  w.RTCPeerConnection = class extends Native {
    constructor(cfg: RTCConfiguration) {
      super(relay ? { ...cfg, iceTransportPolicy: 'relay' } : cfg);
      w.pcs.push(this);
    }
  };
  // Listen in on what the page plays, so tests can tell sound from silence.
  const connect = AudioNode.prototype.connect as (...args: any[]) => any;
  (AudioNode.prototype as any).connect = function (this: AudioNode, to: any, ...rest: any[]) {
    if (to instanceof AudioDestinationNode) {
      const ear = this.context.createAnalyser();
      connect.call(this, ear);
      (w.ears ??= []).push(ear);
    }
    return connect.call(this, to, ...rest);
  };
  w.loudness = () => Math.max(0, ...(w.ears ?? []).map((ear: AnalyserNode) => {
    const data = new Float32Array(ear.fftSize);
    ear.getFloatTimeDomainData(data);
    return Math.max(...data);
  }));
}

export async function start() {
  const dns = await fakeDns(Number(DNS_PORT ?? 0), DNS_PORT ? '0.0.0.0' : '127.0.0.1');
  let url = M5R_URL!;
  let stop = async () => {};
  if (!url) {
    // The port has to be known up front, because it is part of the origin the server checks.
    const probe = createServer().listen(0, '127.0.0.1');
    await new Promise((r) => probe.once('listening', r));
    const { port } = probe.address() as AddressInfo;
    await new Promise((r) => probe.close(r));
    url = `http://localhost:${port}`;
    const { app } = await buildApp({
      port, host: '127.0.0.1', publicOrigin: url, dataDir: mkdtempSync(join(tmpdir(), 'm5r-')),
      webRoot: join(import.meta.dirname, '../web/dist'), dnsServers: [dns.address], turnUrls: [], turnSecret: '',
      adminDomains: [ADMIN], supportDomain: SUPPORT, fileMaxMb: 25, fileQuotaMb: 100,
    });
    await app.listen({ port, host: '127.0.0.1' });
    stop = () => app.close();
  }

  // The full browser, because the smaller headless one has no notifications. Sound needs a click, as for real users.
  const browser = await chromium.launch({ channel: 'chromium', args: ['--ignore-certificate-errors', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=document-user-activation-required'] });
  const errors: string[] = [];

  return {
    url,
    dns,
    errors,
    /** `before` runs in the page ahead of its own code. */
    async person(name: string, options: BrowserContextOptions = {}, path = '/', before?: () => void) {
      const context = await browser.newContext({
        permissions: ['camera', 'microphone', 'notifications', 'clipboard-write', 'clipboard-read'], ignoreHTTPSErrors: true, colorScheme: DARK ? 'dark' : 'light', ...options,
      });
      await context.addInitScript(listenIn, !!RELAY);
      if (before) await context.addInitScript(before);
      const page = await context.newPage();
      page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
      page.on('dialog', (d) => d.accept());
      page.on('console', (m) => {
        // Being signed out, refused or slowed down, and switching the network off, are part of the tests.
        if (m.type() === 'error' && !/401|403|429|ERR_INTERNET_DISCONNECTED/.test(m.text())) errors.push(`${name}: ${m.text()}`);
      });
      await page.goto(url + path);
      return page;
    },
    async signUp(page: Page, domain: string) {
      await page.getByLabel('Your domain', { exact: true }).fill(domain);
      await shot(page, 'sign-in');
      await button(page, 'Use this domain').click();
      await button(page, 'Check now').click();
      await page.getByText('Not there yet').waitFor();
      await shot(page, 'record');
      const [, name, value] = await page.locator('.record dd').allTextContents();
      dns.txt.set(name!, [value!]);
      await button(page, 'Check now').click();
      await page.getByText('can be called').waitFor();
    },
    async finish() {
      await browser.close();
      await stop();
      dns.close();
    },
  };
}

/** The telephone, while there is a call on it. */
export const CALL = ".telephone:not([data-phase='idle'])";

export async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}

/**
 * Look at a page nobody has touched. Playwright's own functions all count as a
 * click to the browser, which is exactly what must not have happened yet.
 */
export async function untouched(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const look = async <T>(expression: string) => (await cdp.send('Runtime.evaluate', { expression, returnByValue: true, userGesture: false })).result.value as T;
  return {
    look,
    async until(expression: string) {
      for (let i = 0; i < 80; i++) {
        if (await look<boolean>(expression)) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.fail(`never happened: ${expression}`);
    },
  };
}

/** Wait until the page makes a sound. */
export const hears = (page: Page) => page.waitForFunction(() => (window as any).loudness() > 0.05, null, { polling: 30, timeout: 6000 });
export async function silent(page: Page) {
  for (let i = 0; i < 12; i++) {
    assert.ok((await page.evaluate(() => (window as any).loudness())) < 0.001, 'should be quiet');
    await page.waitForTimeout(100);
  }
}
