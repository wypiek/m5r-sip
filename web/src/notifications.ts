import { api } from './api.ts';
import { tellNative } from './native.ts';
import { go } from './router.ts';

const WANTED = 'm5r-push';

export const canPush = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
/** iPhones and iPads only offer notifications to apps on the home screen. */
export const needsInstall = !canPush && /iPhone|iPad|Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1;

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (typeof e.data?.open === 'string') go(e.data.open);
  });
}

async function subscribe() {
  const { pushKey } = await api.info();
  const { pushManager } = await navigator.serviceWorker.ready;
  const key = Uint8Array.from(atob(pushKey.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  let sub = await pushManager.getSubscription();
  const current = sub?.options.applicationServerKey;
  if (sub && current && new Uint8Array(current).join() !== key.join()) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await api.pushOn(sub.toJSON());
}

/** Must be called from a click. */
export async function turnOnPush() {
  if ((await Notification.requestPermission()) !== 'granted') {
    throw new Error("Notifications are blocked. Allow them in your browser's settings for this site.");
  }
  try {
    await subscribe();
  } catch {
    throw new Error('This browser could not set up notifications.');
  }
  localStorage.setItem(WANTED, 'on');
}

export async function turnOffPush() {
  localStorage.removeItem(WANTED);
  await api.pushOff();
  await forgetPush();
}

/** Browsers replace subscriptions now and then: hand over the current one at each start. */
export function renewPush() {
  if (canPush && localStorage.getItem(WANTED) && Notification.permission === 'granted') subscribe().catch(() => {});
}

export async function forgetPush() {
  localStorage.removeItem(WANTED);
  if (!canPush) return;
  const sub = await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();
  await sub?.unsubscribe();
}

export async function clearNotifications(tag: string) {
  tellNative({ t: 'read', chatId: tag });
  const registration = await navigator.serviceWorker?.getRegistration();
  // Android's WebView has service workers, but not this.
  for (const n of (await registration?.getNotifications?.({ tag })) ?? []) n.close();
}
