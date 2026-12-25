import { Resvg } from '@resvg/resvg-js';
import * as fontkit from 'fontkit';
import { createRequire } from 'node:module';

const WIDTH = 1200;
const HEIGHT = 630;
const MARGIN = 72;
const INK = '#14170f';

// Text is drawn as outlines, so no fonts need to be installed on the server.
const font = fontkit.openSync(
  createRequire(import.meta.url).resolve('@fontsource-variable/archivo/files/archivo-latin-wdth-normal.woff2'),
) as fontkit.Font;

const weights = new Map<string, fontkit.Font>();
function face(wght: number, wdth: number) {
  const key = `${wght}/${wdth}`;
  let f = weights.get(key);
  if (!f) weights.set(key, (f = font.getVariation({ wght, wdth })));
  return f;
}

const advance = (text: string, size: number, wdth: number, wght: number) => {
  const f = face(wght, wdth);
  return (f.layout(text).advanceWidth * size) / f.unitsPerEm;
};

function draw(text: string, x: number, y: number, size: number, wdth: number, wght: number) {
  const f = face(wght, wdth);
  const scale = size / f.unitsPerEm;
  const run = f.layout(text);
  let pen = 0;
  const glyphs = run.glyphs.map((glyph, i) => {
    const path = `<path transform="translate(${pen} 0)" d="${glyph.path.toSVG()}"/>`;
    pen += run.positions[i]!.xAdvance;
    return path;
  });
  return `<g fill="${INK}" transform="translate(${x} ${y}) scale(${scale} ${-scale})">${glyphs.join('')}</g>`;
}

/** Same idea as on the site: letters get narrower before they get smaller. */
function drawFitted(text: string, y: number, max: number) {
  const room = WIDTH - 2 * MARGIN;
  const wdth = [125, 118, 111, 104, 97, 90, 83, 76, 69, 62].find((w) => advance(text, max, w, 700) <= room) ?? 62;
  const size = Math.min(max, (max * room) / advance(text, max, wdth, 700));
  return draw(text, MARGIN, y + size * 0.35, size, wdth, 700);
}

const ICON = `<g transform="translate(${MARGIN - 7} 52) scale(1.5)" fill="${INK}"><path d="M14 27C16 13 48 13 50 27" fill="none" stroke="${INK}" stroke-width="8"/><rect x="7" y="23" width="16" height="12" rx="4"/><rect x="41" y="23" width="16" height="12" rx="4"/><circle cx="32" cy="43" r="10"/></g>`;

const KEEP = 200;
const cache = new Map<string, Buffer>();

/** The picture shown when a link to M5R is pasted somewhere. Text must be plain ASCII. */
export function banner(title: string, line: string): Buffer {
  const key = `${title}\n${line}`;
  let png = cache.get(key);
  if (!png) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}"><rect width="100%" height="100%" fill="#ffc31f"/>${ICON}${draw('M5R', MARGIN + 104, 124, 60, 125, 800)}${drawFitted(title, 340, 210)}${draw(line, MARGIN, 552, 42, 100, 500)}</svg>`;
    png = new Resvg(svg, { font: { loadSystemFonts: false } }).render().asPng();
  }
  // Re-inserting keeps the most recently used ones at the end.
  cache.delete(key);
  cache.set(key, png);
  if (cache.size > KEEP) cache.delete(cache.keys().next().value!);
  return png;
}
