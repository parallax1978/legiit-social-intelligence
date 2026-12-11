#!/usr/bin/env node
// @ts-check
/**
 * Renders the extension's icons (PNG, 16/32/48/128 px) from the Legiit mark used for the app's own
 * icon (src/app/icon.svg): the brand-gradient chevron on the dark rounded square.
 *
 * No dependencies: the mark is a rounded square and one straight-edged polygon, so it is drawn here
 * with 8×8 supersampling and written as PNG with node:zlib. Output is deterministic.
 *
 *   node extension/tools/make-icons.mjs
 *
 * This folder is a development tool and is left out of the packaged extension.
 */

import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";

export const ICON_SIZES = Object.freeze([16, 32, 48, 128]);

/** The mark in a 64 × 64 box, as in src/app/icon.svg. */
const BOX = 64;
const CORNER = 14;
const BACKGROUND = [0x10, 0x18, 0x28]; // #101828, the brand dark
/** Chevron of the Legiit logo, placed with translate(12 16.5) scale(1.2011). */
const CHEVRON = [
  [0, 11.215],
  [0, 25.965],
  [16.653, 15.422],
  [33.305, 25.965],
  [33.305, 11.215],
  [16.653, 0],
].map(([x, y]) => [12 + 1.2011 * x, 16.5 + 1.2011 * y]);
const CHEVRON_LEFT = Math.min(...CHEVRON.map(([x]) => x));
const CHEVRON_RIGHT = Math.max(...CHEVRON.map(([x]) => x));
/** Gradient across the chevron, right (offset 0) to left (offset 1), as in the logo. */
const STOPS = [
  [0, [0xcc, 0x20, 0x8e]],
  [0.5, [0x9a, 0x1a, 0xb0]],
  [1, [0x67, 0x13, 0xd2]],
];

const SAMPLES = 8;

/** @param {number} x @param {number} y */
function insideRoundedSquare(x, y) {
  if (x < 0 || y < 0 || x > BOX || y > BOX) return false;
  const cx = x < CORNER ? CORNER : x > BOX - CORNER ? BOX - CORNER : x;
  const cy = y < CORNER ? CORNER : y > BOX - CORNER ? BOX - CORNER : y;
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= CORNER * CORNER;
}

/** Even-odd rule. @param {number} x @param {number} y */
function insideChevron(x, y) {
  let inside = false;
  for (let i = 0, j = CHEVRON.length - 1; i < CHEVRON.length; j = i++) {
    const [xi, yi] = CHEVRON[i];
    const [xj, yj] = CHEVRON[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** @param {number} x */
function gradientAt(x) {
  const t = Math.min(1, Math.max(0, (CHEVRON_RIGHT - x) / (CHEVRON_RIGHT - CHEVRON_LEFT)));
  for (let i = 1; i < STOPS.length; i++) {
    const [o1, c1] = /** @type {[number, number[]]} */ (STOPS[i]);
    const [o0, c0] = /** @type {[number, number[]]} */ (STOPS[i - 1]);
    if (t <= o1) {
      const f = (t - o0) / (o1 - o0);
      return c0.map((v, k) => v + (c1[k] - v) * f);
    }
  }
  return /** @type {number[]} */ (STOPS[STOPS.length - 1][1]);
}

/**
 * RGBA pixels of the icon at `size` × `size`.
 * @param {number} size
 * @returns {Uint8Array}
 */
export function renderIcon(size) {
  const out = new Uint8Array(size * size * 4);
  const scale = BOX / size;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const x = (px + (sx + 0.5) / SAMPLES) * scale;
          const y = (py + (sy + 0.5) / SAMPLES) * scale;
          /** @type {number[] | null} */
          let color = null;
          if (insideChevron(x, y)) color = gradientAt(x);
          else if (insideRoundedSquare(x, y)) color = BACKGROUND;
          if (color) {
            r += color[0];
            g += color[1];
            b += color[2];
            a += 1;
          }
        }
      }
      const at = (py * size + px) * 4;
      if (a > 0) {
        out[at] = Math.round(r / a);
        out[at + 1] = Math.round(g / a);
        out[at + 2] = Math.round(b / a);
        out[at + 3] = Math.round((a / (SAMPLES * SAMPLES)) * 255);
      }
    }
  }
  return out;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (as used by PNG and ZIP). @param {Uint8Array} bytes */
export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** @param {string} type @param {Uint8Array} data */
function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const body = Buffer.concat([head.subarray(4), Buffer.from(data)]);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([head.subarray(0, 4), body, tail]);
}

/**
 * A PNG file (8-bit RGBA, no filtering) for the given pixels.
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array} rgba
 */
export function encodePng(width, height, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // colour type: RGBA
  header[10] = 0; // compression
  header[11] = 0; // filter method
  header[12] = 0; // no interlace
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    rows[y * (width * 4 + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(rows, y * (width * 4 + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows, { level: 9 })),
    chunk("IEND", new Uint8Array(0)),
  ]);
}

function main() {
  const iconsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "icons");
  for (const size of ICON_SIZES) {
    const file = join(iconsDir, `icon-${size}.png`);
    writeFileSync(file, encodePng(size, size, renderIcon(size)));
    console.log(`wrote ${file}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
