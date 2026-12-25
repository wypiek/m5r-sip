import { app } from 'electron';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DEFAULTS = { server: 'https://twitter.democrat', toldAboutTray: false };
const file = join(app.getPath('userData'), 'm5r.json');

export const settings = { ...DEFAULTS };
try {
  Object.assign(settings, JSON.parse(readFileSync(file, 'utf8')));
} catch {
  // First start.
}

export function save(patch) {
  Object.assign(settings, patch);
  mkdirSync(app.getPath('userData'), { recursive: true });
  // Via a second file, so that a crash can't leave half of one.
  writeFileSync(`${file}.new`, JSON.stringify(settings, null, 2));
  renameSync(`${file}.new`, file);
}

/** "m5r.example.com" → "https://m5r.example.com", or null. */
export function serverOrigin(typed) {
  const text = String(typed).trim();
  const local = /^(http:\/\/)?(localhost|127\.0\.0\.1)(:|\/|$)/.test(text);
  const full = /^https?:\/\//.test(text) ? text : `${local ? 'http' : 'https'}://${text}`;
  if (!URL.canParse(full)) return null;
  const { origin, protocol } = new URL(full);
  return protocol === 'https:' || local ? origin : null;
}

// --- Starting together with the computer. Electron does this everywhere but on Linux.

const autostart = join(app.getPath('appData'), 'autostart', 'm5r.desktop');

export function startsAtLogin() {
  if (process.platform !== 'linux') return app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin;
  try {
    return readFileSync(autostart, 'utf8').length > 0;
  } catch {
    return false;
  }
}

export function startAtLogin(on) {
  if (process.platform !== 'linux') return app.setLoginItemSettings({ openAtLogin: on, args: ['--hidden'] });
  if (!on) return rmSync(autostart, { force: true });
  mkdirSync(join(autostart, '..'), { recursive: true });
  // An AppImage unpacks itself to a new place each time, so point to the file itself.
  const command = (process.env.APPIMAGE ?? process.execPath).replace(/["\\$`]/g, '\\$&').replaceAll('%', '%%');
  writeFileSync(autostart, `[Desktop Entry]\nType=Application\nName=M5R\nExec="${command}" --hidden\n`);
}
