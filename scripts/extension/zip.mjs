#!/usr/bin/env node
// @ts-check
/**
 * Packages the browser extension for download:
 *
 *   node scripts/extension/zip.mjs
 *
 * writes public/downloads/legiit-intelligence-extension.zip from extension/, with every file inside
 * one folder (legiit-intelligence-extension/) so unzipping gives the folder to load in the browser.
 * Development tools (extension/tools) and hidden files are left out.
 *
 * No dependencies: a plain ZIP writer on node:zlib (deflate where it helps, stored otherwise).
 * The archive is deterministic (sorted entries, fixed timestamps), so it only changes when the
 * extension does.
 */

import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateRawSync } from "node:zlib";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const EXTENSION_DIR = join(ROOT, "extension");
export const OUTPUT_FILE = join(ROOT, "public", "downloads", "legiit-intelligence-extension.zip");
/** The folder every file sits in inside the archive. */
export const ARCHIVE_FOLDER = "legiit-intelligence-extension";

/** Paths (relative to extension/, with "/") that are never packaged. */
const EXCLUDED_DIRS = new Set(["tools"]);

/** Fixed modification time for every entry: 2026-12-01 00:00:00 (DOS date and time fields). */
const DOS_TIME = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (12 << 5) | 1;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** @param {Uint8Array} bytes */
export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * The files to package, relative to `dir` with "/" separators, sorted.
 * @param {string} [dir]
 * @returns {string[]}
 */
export function listExtensionFiles(dir = EXTENSION_DIR) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} current */
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      if (name.startsWith(".")) continue;
      const full = join(current, name);
      const rel = relative(dir, full).split(sep).join("/");
      if (statSync(full).isDirectory()) {
        if (!EXCLUDED_DIRS.has(rel)) walk(full);
      } else {
        out.push(rel);
      }
    }
  };
  walk(dir);
  return out.sort();
}

/**
 * @typedef {{ name: string; data: Uint8Array }} ZipInput
 * @typedef {{ name: string; method: 0 | 8; crc: number; size: number; compressed: Uint8Array; offset: number; directory: boolean }} ZipEntry
 */

/**
 * A ZIP archive with the given files. Folder entries are added for every folder on the way.
 * @param {ZipInput[]} files names with "/" separators; no leading "/" and no ".."
 * @returns {Buffer}
 */
export function buildZip(files) {
  /** @type {ZipInput[]} */
  const items = [];
  const folders = new Set();
  for (const file of files) {
    if (file.name.startsWith("/") || file.name.split("/").includes("..") || file.name.includes("\\")) {
      throw new Error(`Unsafe name in archive: ${file.name}`);
    }
    const parts = file.name.split("/");
    for (let i = 1; i < parts.length; i++) folders.add(`${parts.slice(0, i).join("/")}/`);
  }
  for (const folder of [...folders].sort()) items.push({ name: folder, data: new Uint8Array(0) });
  for (const file of [...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) items.push(file);

  /** @type {Buffer[]} */
  const chunks = [];
  /** @type {ZipEntry[]} */
  const entries = [];
  let offset = 0;
  for (const item of items) {
    const directory = item.name.endsWith("/");
    const data = Buffer.from(item.data);
    const deflated = directory ? data : deflateRawSync(data, { level: 9 });
    const useDeflate = !directory && deflated.length < data.length;
    const compressed = useDeflate ? deflated : data;
    const entry = {
      name: item.name,
      method: /** @type {0 | 8} */ (useDeflate ? 8 : 0),
      crc: crc32(data),
      size: data.length,
      compressed,
      offset,
      directory,
    };
    const nameBytes = Buffer.from(item.name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(entry.method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(entry.crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBytes, compressed);
    offset += local.length + nameBytes.length + compressed.length;
    entries.push(entry);
  }

  const centralStart = offset;
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by: Unix, version 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(entry.method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(entry.crc, 16);
    central.writeUInt32LE(entry.compressed.length, 20);
    central.writeUInt32LE(entry.size, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attributes
    // Unix permissions in the high half (folders 0755 + MS-DOS folder flag, files 0644).
    const external = entry.directory ? ((0o40755 << 16) | 0x10) >>> 0 : (0o100644 << 16) >>> 0;
    central.writeUInt32LE(external, 38);
    central.writeUInt32LE(entry.offset, 42);
    chunks.push(central, nameBytes);
    offset += central.length + nameBytes.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(offset - centralStart, 12);
  end.writeUInt32LE(centralStart, 16);
  end.writeUInt16LE(0, 20);
  chunks.push(end);
  return Buffer.concat(chunks);
}

/**
 * The packaged extension: every file of extension/ (tools and hidden files excepted) under
 * ARCHIVE_FOLDER/.
 * @param {string} [dir]
 */
export function packageExtension(dir = EXTENSION_DIR) {
  const files = listExtensionFiles(dir).map((name) => ({ name: `${ARCHIVE_FOLDER}/${name}`, data: readFileSync(join(dir, name)) }));
  if (!files.some((file) => file.name === `${ARCHIVE_FOLDER}/manifest.json`)) throw new Error("extension/manifest.json is missing");
  return buildZip(files);
}

function main() {
  const zip = packageExtension();
  mkdirSync(dirname(OUTPUT_FILE), { recursive: true });
  writeFileSync(OUTPUT_FILE, zip);
  const manifest = JSON.parse(readFileSync(join(EXTENSION_DIR, "manifest.json"), "utf8"));
  console.log(`wrote ${relative(ROOT, OUTPUT_FILE)} (version ${manifest.version}, ${listExtensionFiles().length} files, ${zip.length} bytes)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
