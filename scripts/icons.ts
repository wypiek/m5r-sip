// Redraws every PNG icon from web/public/icon.svg: npm run icons
import { Resvg } from '@resvg/resvg-js';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const dir = join(root, 'web/public');
const desktop = join(root, 'apps/desktop');
const icon = readFileSync(join(dir, 'icon.svg'), 'utf8');
// iOS and Android cut out their own corners, so those get a full square.
const square = icon.replace(' rx="14"', '');
// Android may crop a maskable icon to a circle: keep the drawing in the middle.
const maskable = square.replace('viewBox="0 0 64 64"', 'viewBox="-8 -8 80 80"').replace('<rect width="64" height="64"', '<rect x="-8" y="-8" width="80" height="80"');
// Notification badges on Android use only the shape, not the colours.
const badge = icon.replace(/<rect width="64"[^>]*\/>/, '').replaceAll('#14170f', '#fff');

// macOS icons keep a margin inside their square.
const dock = icon.replace('viewBox="0 0 64 64"', 'viewBox="-7 -7 78 78"');
const template = badge.replaceAll('#fff', '#000');
const dot = '<circle cx="50" cy="14" r="13" fill="#d3281c" stroke="#fff" stroke-width="3"/>';

for (const [path, svg, size] of [
  [`${dir}/icon-192.png`, icon, 192],
  [`${dir}/icon-512.png`, icon, 512],
  [`${dir}/icon-maskable.png`, maskable, 512],
  [`${dir}/apple-touch-icon.png`, square, 180],
  [`${dir}/badge.png`, badge, 96],
  [`${desktop}/build/icon.png`, dock, 1024],
  [`${desktop}/assets/icon.png`, icon, 256],
  [`${desktop}/assets/tray.png`, icon, 32],
  [`${desktop}/assets/tray@2x.png`, icon, 64],
  [`${desktop}/assets/tray-unread.png`, icon.replace('</svg>', `${dot}</svg>`), 32],
  [`${desktop}/assets/tray-unread@2x.png`, icon.replace('</svg>', `${dot}</svg>`), 64],
  [`${desktop}/assets/trayTemplate.png`, template, 18],
  [`${desktop}/assets/trayTemplate@2x.png`, template, 36],
  [`${desktop}/assets/unread.png`, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="#d3281c"/></svg>', 32],
] as const) {
  writeFileSync(path, new Resvg(svg, { fitTo: { mode: 'width', value: size } }).render().asPng());
}
