import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, Notification, powerSaveBlocker, screen, session, shell, systemPreferences, Tray } from 'electron';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { save, serverOrigin, settings, startAtLogin, startsAtLogin } from './settings.js';
import { update, watchForUpdates } from './updates.js';

const mac = process.platform === 'darwin';
const asset = (name) => join(import.meta.dirname, '../assets', name);
const SETUP = pathToFileURL(join(import.meta.dirname, 'setup.html')).href;
const CARD_PAGE = pathToFileURL(join(import.meta.dirname, 'card.html')).href;
const CARD = { width: 348, height: 132 };
/** The telephone's body. `--body` in web/src/desk/desk.css. */
const BLACK = '#0b0d08';

// Hidden windows normally get slowed down, and a phone in the tray is hidden most of the time.
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-features', 'IntensiveWakeUpThrottling');
app.setAppUserModelId('uk.m5r.app');

let win;
let tray;
let quitting = false;
/** The page is ready to be told things. */
let ready = false;
let waiting = [];
let unread = 0;
let call = { phase: 'idle' };
let awake = null;

// --- One copy at a time. Opening M5R again shows the one that is running.

if (!app.requestSingleInstanceLock()) app.exit();
app.on('second-instance', (_e, argv) => {
  show();
  openLink(argv);
});
app.on('open-url', (e, url) => { // macOS
  e.preventDefault();
  openLink([url]);
});
if (process.defaultApp) app.setAsDefaultProtocolClient('m5r', process.execPath, [app.getAppPath()]);
else app.setAsDefaultProtocolClient('m5r');

/** m5r:alice.com and m5r://alice.com get ready to call alice.com. */
function openLink(args) {
  const domain = args.map((a) => /^m5r:(?:\/\/)?@?([a-z0-9.-]{3,253})\/?$/i.exec(a)?.[1]).find(Boolean);
  if (domain) tell({ t: 'open', path: `/@${domain.toLowerCase()}` });
}

// --- The window

function createWindow(hidden) {
  // Settings lists this device by it.
  app.userAgentFallback = app.userAgentFallback.replace(/ \S+(?= Chrome\/)/, ` M5R-Desktop/${app.getVersion()}`).replace(/ Electron\/\S+/, '');
  win = new BrowserWindow({
    width: 1040, height: 700, minWidth: 820, minHeight: 560,
    show: false,
    icon: asset('icon.png'),
    // The page draws the whole window. The system only adds its buttons, on the black strip at the top.
    titleBarStyle: 'hidden',
    ...(mac ? { trafficLightPosition: { x: 16, y: 13 } } : { titleBarOverlay: { color: BLACK, symbolColor: '#c4ccbb', height: 40 } }),
    autoHideMenuBar: true,
    backgroundColor: BLACK,
    webPreferences: {
      preload: join(import.meta.dirname, 'preload.cjs'),
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  if (!hidden) win.once('ready-to-show', () => win.show());

  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (settings.toldAboutTray) return;
    save({ toldAboutTray: true });
    notify({ title: 'M5R is still running', body: 'So that people can call you. To stop it, choose Quit from its icon.' });
  });
  win.on('focus', () => win.flashFrame(false));
  for (const event of ['focus', 'blur', 'show', 'hide', 'minimize', 'restore']) win.on(event, updateCard);

  const { webContents } = win;
  webContents.on('will-prevent-unload', (e) => {
    const choice = dialog.showMessageBoxSync(win, { message: 'You are in a call.', buttons: ['Hang up', 'Stay'], defaultId: 1, cancelId: 1 });
    if (choice === 0) e.preventDefault(); // Prevents the preventing, so the page goes away.
    else quitting = false;
  });
  webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) ready = false;
  });
  webContents.on('did-fail-load', (_e, code, _text, _url, isMainFrame) => {
    if (isMainFrame && code !== -3) showSetup('unreachable'); // -3: replaced by another load
  });
  webContents.on('render-process-gone', (_e, { reason }) => {
    onCall({ phase: 'idle' });
    if (reason !== 'clean-exit') setTimeout(load, 1000);
  });
  load();
}

const load = () => void win.loadURL(settings.server).catch(() => {}); // see did-fail-load

let retry;
function showSetup(reason = '') {
  clearInterval(retry);
  void win.loadURL(`${SETUP}#${reason}`);
  if (reason !== 'unreachable') return;
  retry = setInterval(async () => {
    if (!(await isM5R(settings.server))) return;
    clearInterval(retry);
    load();
  }, 5000);
}

function show() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// Only the server's own page may live in the window. Everything else goes to the browser.
app.on('web-contents-created', (_e, contents) => {
  contents.on('will-navigate', (e, url) => {
    if (new URL(url).origin === settings.server) return;
    e.preventDefault();
    openOutside(url);
  });
  contents.setWindowOpenHandler(({ url }) => {
    openOutside(url);
    return { action: 'deny' };
  });
  contents.on('will-attach-webview', (e) => e.preventDefault());
});
function openOutside(url) {
  if (/^https?:\/\//.test(url)) void shell.openExternal(url);
}

const ALLOWED = new Set(['media', 'speaker-selection', 'clipboard-sanitized-write', 'fullscreen', 'screen-wake-lock']);
function setPermissions() {
  const fromServer = (url) => URL.canParse(url ?? '') && new URL(url).origin === settings.server;
  session.defaultSession.setPermissionCheckHandler((_c, permission, origin) => ALLOWED.has(permission) && fromServer(origin));
  session.defaultSession.setPermissionRequestHandler(async (_c, permission, done, details) => {
    if (!ALLOWED.has(permission) || !fromServer(details.requestingUrl)) return done(false);
    if (permission !== 'media' || !mac) return done(true);
    const kinds = (details.mediaTypes ?? []).map((k) => (k === 'video' ? 'camera' : 'microphone'));
    const answers = await Promise.all(kinds.map((k) => systemPreferences.askForMediaAccess(k)));
    done(answers.every(Boolean));
  });
}

// --- Choosing a server

/** Whether an M5R server answers there. */
async function isM5R(origin) {
  try {
    const res = await net.fetch(`${origin}/api/info`, { signal: AbortSignal.timeout(8000) });
    return typeof (await res.json()).pushKey === 'string';
  } catch {
    return false;
  }
}
const fromSetup = (e) => e.senderFrame?.url.startsWith(SETUP);
ipcMain.handle('setup:load', (e) => fromSetup(e) && { server: settings.server, startAtLogin: startsAtLogin() });
ipcMain.handle('setup:save', async (e, wanted) => {
  if (!fromSetup(e)) return;
  const origin = serverOrigin(wanted.server);
  if (!origin || !(await isM5R(origin))) return `There is no M5R server at ${wanted.server}.`;
  startAtLogin(!!wanted.startAtLogin);
  save({ server: origin });
  clearInterval(retry);
  load();
});

// --- The card: a small window that floats above everything during a call, unless M5R itself is in front

let card = null;
let cardReady = false;
function updateCard() {
  const wanted = call.phase !== 'idle' && !win.isFocused();
  if (!wanted) return void card?.hide();
  if (!card) {
    card = new BrowserWindow({
      width: CARD.width, height: CARD.height, show: false, frame: false, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
      skipTaskbar: true, alwaysOnTop: true, title: 'M5R call', icon: asset('icon.png'), backgroundColor: BLACK,
      webPreferences: { preload: join(import.meta.dirname, 'preload.cjs') },
    });
    card.setAlwaysOnTop(true, 'floating');
    if (mac) card.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    card.on('close', (e) => {
      if (quitting) return;
      e.preventDefault();
      card.hide();
    });
    void card.loadURL(CARD_PAGE);
  }
  if (cardReady) card.webContents.send('card', call);
  if (card.isVisible()) return;
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  card.setPosition(workArea.x + workArea.width - CARD.width - 16, workArea.y + 16);
  card.showInactive(); // Without taking the keyboard away from whatever they are typing.
}
const fromCard = (e) => e.sender === card?.webContents && e.senderFrame?.url === CARD_PAGE;
ipcMain.on('card', (e, action) => {
  if (!fromCard(e)) return;
  switch (action) {
    case 'ready':
      cardReady = true;
      return card.webContents.send('card', call);
    case 'answer':
      if (call.phase !== 'incoming') return;
      tell({ t: 'answer', callId: call.callId });
      if (call.video) show(); // The card has no room for a picture.
      return;
    case 'hangup': return tell({ t: 'hangup' });
    case 'mute': return tell({ t: 'mute' });
    case 'open': return show();
  }
});

// --- What the page tells us. The messages are described in web/src/native.ts.

ipcMain.on('m5r', (e, json) => {
  if (e.sender !== win.webContents || e.senderFrame?.origin !== settings.server) return;
  const msg = JSON.parse(json);
  switch (msg.t) {
    case 'me':
      ready = true;
      for (const m of waiting.splice(0)) tell(m);
      return;
    case 'call': return onCall(msg);
    case 'unread': return onUnread(msg.count);
    case 'message':
      return void notify({ title: msg.title, body: msg.body, silent: true }, () => tell({ t: 'open', path: `/chats/${msg.chatId}` }));
    case 'menu': {
      let chosen = '';
      const items = msg.items.map(({ id, label }) => (label ? { label: String(label), click: () => (chosen = String(id)) } : { type: 'separator' }));
      // On some systems the menu closes just before the click arrives.
      return Menu.buildFromTemplate(items).popup({ window: win, callback: () => setTimeout(() => tell({ t: 'menu', id: chosen }), 50) });
    }
    case 'app-settings':
      if (call.phase === 'idle') showSetup();
  }
});

function tell(msg) {
  if (!ready) return void waiting.push(msg);
  // JSON is valid JavaScript, so this can't be anything but data.
  void win.webContents.executeJavaScript(`dispatchEvent(new CustomEvent('m5r-native', { detail: ${JSON.stringify(msg)} }))`);
}

const notes = new Set(); // Or they are garbage-collected, and clicking does nothing.
function notify(options, onClick) {
  if (!Notification.isSupported()) return null;
  const note = new Notification({ icon: mac ? undefined : asset('icon.png'), ...options });
  notes.add(note);
  note.on('close', () => notes.delete(note));
  note.on('click', () => {
    show();
    onClick?.();
  });
  note.show();
  return note;
}

function onCall(next) {
  const before = call.phase;
  call = next;
  updateCard();
  if (next.phase === 'incoming' && before !== 'incoming' && !win.isFocused()) {
    win.flashFrame(true);
    app.dock?.bounce('critical');
  } else if (next.phase !== 'incoming' && before === 'incoming') win.flashFrame(false);
  const busy = next.phase === 'live' || next.phase === 'outgoing';
  if (busy && awake === null) awake = powerSaveBlocker.start('prevent-display-sleep');
  if (!busy && awake !== null) {
    powerSaveBlocker.stop(awake);
    awake = null;
  }
}

// --- Tray

const trayIcon = () => {
  if (!mac) return asset(unread ? 'tray-unread.png' : 'tray.png');
  const image = nativeImage.createFromPath(asset('trayTemplate.png'));
  image.setTemplateImage(true);
  return image;
};

function onUnread(count) {
  if (count === unread) return;
  unread = count;
  app.setBadgeCount(count);
  if (process.platform === 'win32') win.setOverlayIcon(count ? nativeImage.createFromPath(asset('unread.png')) : null, count ? `${count} unread` : '');
  tray?.setImage(trayIcon());
  tray?.setTitle(count ? String(count) : '');
  tray?.setToolTip(count ? `M5R: ${count} unread` : 'M5R');
}

function quit() {
  quitting = true;
  app.quit();
}

function setMenus() {
  const settingsItem = { label: 'App settings…', click: () => { show(); if (call.phase === 'idle') showSetup(); } };
  tray?.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open M5R', click: show },
    ...(update ? [{ label: update.label, click: update.run }] : []),
    settingsItem,
    { type: 'separator' },
    { label: 'Quit M5R', click: quit },
  ]));
  const appMenu = { label: 'M5R', submenu: [settingsItem, { type: 'separator' }, ...(mac ? [{ role: 'hide' }, { role: 'hideOthers' }, { type: 'separator' }] : []), { label: 'Quit M5R', accelerator: 'CmdOrCtrl+Q', click: quit }] };
  const goTo = (label, path, accelerator) => ({ label, accelerator, click: () => { show(); tell({ t: 'open', path }); } });
  const goMenu = { label: 'Go', submenu: [
    goTo('People', '/', 'CmdOrCtrl+1'), goTo('Calls', '/calls', 'CmdOrCtrl+2'), goTo('Chats', '/chats', 'CmdOrCtrl+3'), goTo('Settings', '/settings', 'CmdOrCtrl+,'),
    { type: 'separator' }, { label: 'Dial', accelerator: 'CmdOrCtrl+L', click: () => { show(); tell({ t: 'dial' }); } },
  ] };
  Menu.setApplicationMenu(Menu.buildFromTemplate([appMenu, { role: 'editMenu' }, goMenu, { label: 'View', submenu: [{ role: 'reload' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' }, { role: 'togglefullscreen' }, { role: 'toggleDevTools' }] }, { role: 'windowMenu' }]));
}

// --- Start

app.on('before-quit', () => (quitting = true));
app.on('activate', show);
app.on('window-all-closed', () => app.quit());
// Not `await`: Electron only gets ready once this file has run to its end.
void app.whenReady().then(() => {
  setPermissions();
  tray = new Tray(trayIcon());
  tray.setToolTip('M5R');
  tray.on('click', () => !mac && show());
  setMenus();
  createWindow(process.argv.includes('--hidden') || (mac && app.getLoginItemSettings().wasOpenedAtLogin));
  openLink(process.argv);
  watchForUpdates(setMenus, (install) => {
    if (call.phase !== 'idle') return;
    quitting = true;
    install();
  });
});
