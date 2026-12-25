import { app, Notification, shell } from 'electron';
import updater from 'electron-updater';

const { autoUpdater } = updater;
const EVERY = 6 * 3600_000;
const PAGE = 'https://github.com/wypiek/m5r-sip/releases/latest';

/** macOS only lets signed apps replace themselves, and a .deb belongs to the package manager. */
const canInstall = process.platform === 'win32' || !!process.env.APPIMAGE;

/** What to offer in the menu, once there is something. */
export let update = null;

/**
 * The page comes from the server and is always current. This is about the app
 * around it, above all the browser engine and its security fixes.
 */
export function watchForUpdates(onChange, install) {
  if (!app.isPackaged) return;
  autoUpdater.autoDownload = canInstall;
  autoUpdater.on('error', () => {}); // offline, or nothing published yet
  const offer = (label, run) => {
    if (update?.label === label) return;
    update = { label, run };
    onChange();
    const note = new Notification({ title: label, body: canInstall ? 'It also installs by itself the next time you quit.' : 'Get it from the download page.', silent: true });
    note.on('click', run);
    note.show();
  };
  if (canInstall) autoUpdater.on('update-downloaded', ({ version }) => offer(`Restart to update to M5R ${version}`, () => install(() => autoUpdater.quitAndInstall(true, true))));
  else autoUpdater.on('update-available', ({ version }) => offer(`Download M5R ${version}`, () => shell.openExternal(PAGE)));

  const check = () => void autoUpdater.checkForUpdates().catch(() => {});
  check();
  setInterval(check, EVERY);
}
