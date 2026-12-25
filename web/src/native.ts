/**
 * Talking to the M5R apps, which show this same page in their own window.
 * They put `m5rNative` on the page before it loads. In a browser it is missing
 * and everything here does nothing.
 */
declare global {
  interface Window {
    m5rNative?: { postMessage(json: string): void };
  }
}

export type ToNative =
  /** Loaded. `domain` is null while signed out. */
  | { t: 'me'; domain: string | null }
  | { t: 'call'; phase: 'idle' | 'incoming' | 'outgoing' | 'live'; callId: string | null; peer: string; name: string; video: boolean;
      /** Only sent to the desktop app, for its floating card. */ muted?: boolean; since?: number | null }
  /** Someone wrote, and nobody is looking at it. Desktop only: on Android the app hears this by itself. */
  | { t: 'message'; chatId: string; title: string; body: string }
  /** Take back the notification about this chat. */
  | { t: 'read'; chatId: string }
  | { t: 'unread'; count: number }
  | { t: 'speaker'; on: boolean }
  | { t: 'share'; url: string }
  /** Android only: colours for the system's bars, a small vibration, and leaving the app. */
  | { t: 'bars'; top: string; bottom: string }
  | { t: 'tick' }
  | { t: 'background' }
  | { t: 'app-settings' }
  /** Desktop only: show the system's own context menu. A missing label is a line between items. */
  | { t: 'menu'; items: MenuItem[] };
export type MenuItem = { id: string; label?: string };

export type FromNative =
  | { t: 'open'; path: string }
  /** From the notification. The call may not have reached this page yet. */
  | { t: 'answer'; callId: string }
  | { t: 'hangup' }
  | { t: 'speaker'; on: boolean }
  | { t: 'mute' }
  /** Android's way back. */
  | { t: 'back' }
  /** Get ready to type a domain. */
  | { t: 'dial' }
  /** What was chosen, or '' for nothing. */
  | { t: 'menu'; id: string };

const app = window.m5rNative;
export const nativeApp = !app ? null : /M5R-Android\//.test(navigator.userAgent) ? 'android' : 'desktop';

/** Both apps have their own look, set in desk/ and pocket/. */
if (nativeApp) document.documentElement.classList.add('app', nativeApp);

export const tellNative = (msg: ToNative) => app?.postMessage(JSON.stringify(msg));

/** The apps send these as events on the window. Returns how to stop. */
export function onNative(fn: (msg: FromNative) => void) {
  const listener = (e: Event) => fn((e as CustomEvent<FromNative>).detail);
  addEventListener('m5r-native', listener);
  return () => removeEventListener('m5r-native', listener);
}

/** Resolves to the id of the chosen item, or ''. */
export function contextMenu(items: MenuItem[]) {
  return new Promise<string>((resolve) => {
    const stop = onNative((msg) => {
      if (msg.t !== 'menu') return;
      stop();
      resolve(msg.id);
    });
    tellNative({ t: 'menu', items });
  });
}
