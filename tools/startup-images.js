// Writes startup/<width>x<height>.png: what an iPhone shows while the app
// starts from the home screen. iOS ignores the manifest's background_color and
// shows white unless index.html links an image of exactly the screen's size.
// They are plain background, so the first screen appears without a jump.
//
//   node tools/startup-images.js     after changing SCREENS or the colour
//
// A new screen size also needs its <link> in index.html (a test checks that).
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

const COLOR = [0x0d, 0x0e, 0x10]; // --bg in styles.css

/** Portrait screens: width and height in CSS pixels, and pixel ratio. */
export const SCREENS = [
  [440, 956, 3], // 16 and 17 Pro Max
  [430, 932, 3], // 14 and 15 Pro Max, 15 and 16 Plus
  [428, 926, 3], // 12 and 13 Pro Max, 14 Plus
  [420, 912, 3], // Air
  [414, 896, 3], // XS Max, 11 Pro Max
  [414, 896, 2], // XR, 11
  [414, 736, 3], // 6s, 7 and 8 Plus
  [402, 874, 3], // 16 Pro, 17, 17 Pro
  [393, 852, 3], // 14 Pro, 15, 15 Pro, 16
  [390, 844, 3], // 12, 13, 14, 16e
  [375, 812, 3], // X, XS, 11 Pro, 12 and 13 mini
  [375, 667, 2], // 6s, 7, 8, SE
  [320, 568, 2], // first SE
];

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

function png(width, height) {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2], 8); // 8 bits per channel, RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, Buffer.from(COLOR))]);
  const pixels = Buffer.alloc(row.length * height, row);
  return Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(pixels, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  const dir = resolve(import.meta.dirname, '../startup');
  await mkdir(dir, { recursive: true });
  for (const [w, h, ratio] of SCREENS) {
    await writeFile(join(dir, `${w * ratio}x${h * ratio}.png`), png(w * ratio, h * ratio));
  }
}
