// Shows notifications while M5R is closed. Nothing is cached: calls need a connection anyway.
addEventListener('install', () => skipWaiting());
addEventListener('activate', (e) => e.waitUntil(clients.claim()));

function describe(p) {
  const base = { icon: '/icon-192.png', badge: '/badge.png' };
  const who = p.name || p.from;
  if (p.type === 'call') {
    return [`${who} is calling`, {
      ...base, tag: p.callId, renotify: true, requireInteraction: true, vibrate: [400, 200, 400, 200, 400],
      body: p.video ? 'Video call. Open M5R to answer.' : 'Open M5R to answer.', data: { path: '/' },
    }];
  }
  if (p.type === 'call-over') {
    // Browsers insist that every push shows something, so replace the ringing one.
    return p.missed
      ? [`Missed call from ${who}`, { ...base, tag: p.callId, data: { path: '/' } }]
      : [`Call from ${who}`, { ...base, tag: p.callId, silent: true, body: 'Handled on another device.', data: { path: '/' } }];
  }
  return [p.title, { ...base, tag: p.chatId, renotify: true, body: p.body, data: { path: `/chats/${p.chatId}` } }];
}

addEventListener('push', (e) => {
  const [title, options] = describe(e.data.json());
  e.waitUntil(registration.showNotification(title, options));
});

addEventListener('notificationclick', (e) => {
  e.notification.close();
  const { path } = e.notification.data;
  e.waitUntil((async () => {
    const [open] = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (!open) return clients.openWindow(path);
    open.postMessage({ open: path });
    return open.focus();
  })());
});
