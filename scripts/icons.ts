// Redraws every PNG icon from web/public/icon.svg: npm run icons
import { Resvg } from '@resvg/resvg-js';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '../web/public');
const icon = readFileSync(join(dir, 'icon.svg'), 'utf8');
// iOS and Android cut out their own corners, so those get a full square.
const square = icon.replace(' rx="14"', '');
// Android may crop a maskable icon to a circle: keep the drawing in the middle.
const maskable = square.replace('viewBox="0 0 64 64"', 'viewBox="-8 -8 80 80"').replace('<rect width="64" height="64"', '<rect x="-8" y="-8" width="80" height="80"');
// Notification badges on Android use only the shape, not the colours.
const badge = icon.replace(/<rect width="64"[^>]*\/>/, '').replaceAll('#14170f', '#fff');

for (const [name, svg, size] of [
  ['icon-192.png', icon, 192],
  ['icon-512.png', icon, 512],
  ['icon-maskable.png', maskable, 512],
  ['apple-touch-icon.png', square, 180],
  ['badge.png', badge, 96],
] as const) {
  writeFileSync(join(dir, name), new Resvg(svg, { fitTo: { mode: 'width', value: size } }).render().asPng());
}
