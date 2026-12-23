/*
 * Generates extension/icons/icon{16,32,48,128}.png — a flat ink rounded-square
 * with a white shield silhouette, matching the popup header mark.
 * Pure Node (zlib), no deps. Run: node scripts/make-icons.mjs
 */
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'extension', 'icons');
const SS = 5; // supersample factor for anti-aliasing

const INK = [0x1c, 0x1b, 0x19];
const PAPER = [0xfb, 0xfa, 0xf8];

// shield outline in a 24-unit box (point at bottom, rounded shoulders)
const SHIELD = [
  [12, 2.6], [19.4, 5.6], [19.4, 11], [18.9, 13.4], [17.4, 16], [14.4, 18.7],
  [12, 20.4], [9.6, 18.7], [6.6, 16], [5.1, 13.4], [4.6, 11], [4.6, 5.6],
];

function pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// CRC32 for PNG chunks
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = t[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
})();

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(CRC(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(size, rgba) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// u,v in [0,1] -> [r,g,b,a]
function sample(u, v) {
  const pad = 0.5 / 16;
  const r = 0.28; // corner radius (fraction of side)
  const x = Math.abs(u - 0.5) - (0.5 - pad - r);
  const y = Math.abs(v - 0.5) - (0.5 - pad - r);
  const sd = Math.hypot(Math.max(x, 0), Math.max(y, 0)) + Math.min(Math.max(x, y), 0) - r;
  if (sd > 0) return [0, 0, 0, 0];

  const gx = (u - 0.5) * (24 / 0.60) + 12;
  const gy = (v - 0.5) * (24 / 0.60) + 12;
  return pointInPoly(gx, gy, SHIELD) ? [...PAPER, 255] : [...INK, 255];
}

function render(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const n = SS * SS;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const [sr, sg, sb, sa] = sample(
            (px + (sx + 0.5) / SS) / size,
            (py + (sy + 0.5) / SS) / size,
          );
          const w = sa / 255;
          r += sr * w;
          g += sg * w;
          b += sb * w;
          a += sa;
        }
      }
      const wsum = a / 255 || 1;
      const i = (py * size + px) * 4;
      rgba[i] = Math.round(r / wsum);
      rgba[i + 1] = Math.round(g / wsum);
      rgba[i + 2] = Math.round(b / wsum);
      rgba[i + 3] = Math.round(a / n);
    }
  }
  return encodePng(size, rgba);
}

mkdirSync(OUT, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  writeFileSync(join(OUT, `icon${size}.png`), render(size));
  console.log(`icons/icon${size}.png`);
}
