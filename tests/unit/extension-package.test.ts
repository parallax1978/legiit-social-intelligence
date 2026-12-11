import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync, inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { MESSAGES } from "../../extension/lib/api.js";
import { DEFAULT_BASE_URL, normalizeBaseUrl, originPattern } from "../../extension/lib/config.js";
import { ICON_SIZES, renderIcon } from "../../extension/tools/make-icons.mjs";
import { ARCHIVE_FOLDER, EXTENSION_DIR, OUTPUT_FILE, buildZip, crc32, listExtensionFiles, packageExtension } from "../../scripts/extension/zip.mjs";

type Manifest = {
  manifest_version: number;
  name: string;
  version: string;
  description: string;
  permissions: string[];
  host_permissions: string[];
  optional_host_permissions: string[];
  icons: Record<string, string>;
  action: { default_popup: string; default_icon: Record<string, string> };
  background: { service_worker: string; type: string };
  options_ui: { page: string };
  content_security_policy: { extension_pages: string };
  [key: string]: unknown;
};

const manifest = JSON.parse(readFileSync(join(EXTENSION_DIR, "manifest.json"), "utf8")) as Manifest;

/** Chrome match patterns: scheme, host ("*", "*.domain" or exact; any port when none is given), path glob. */
function matchesPattern(pattern: string, address: string): boolean {
  const m = /^(\*|https?):\/\/(\*|\*\.[^/:]+|[^/:*]+)(?::(\*|\d+))?(\/.*)$/.exec(pattern);
  if (!m) throw new Error(`Not a match pattern: ${pattern}`);
  const [, scheme, host, port, path] = m;
  const url = new URL(address);
  const urlScheme = url.protocol.slice(0, -1);
  if (scheme === "*" ? urlScheme !== "http" && urlScheme !== "https" : urlScheme !== scheme) return false;
  const hostname = url.hostname.toLowerCase();
  if (host !== "*") {
    if (host.startsWith("*.")) {
      const base = host.slice(2).toLowerCase();
      if (hostname !== base && !hostname.endsWith(`.${base}`)) return false;
    } else if (hostname !== host.toLowerCase()) return false;
  }
  if (port !== undefined && port !== "*" && url.port !== port) return false;
  const glob = new RegExp(`^${path.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return glob.test(`${url.pathname}${url.search}`);
}

describe("manifest", () => {
  it("is Manifest V3 with a semantic version", () => {
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.name).toBe("Legiit Intelligence");
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(manifest.description.length).toBeLessThanOrEqual(132);
  });

  it("asks for the minimum: storage, activeTab, contextMenus and the Legiit Intelligence site only", () => {
    expect([...manifest.permissions].sort()).toEqual(["activeTab", "contextMenus", "storage"]);
    expect(manifest.host_permissions).toEqual([`${DEFAULT_BASE_URL}/*`]);
    for (const absent of ["content_scripts", "web_accessible_resources", "externally_connectable", "optional_permissions", "key", "update_url"]) {
      expect(manifest).not.toHaveProperty(absent);
    }
    const text = JSON.stringify(manifest);
    for (const broad of ["<all_urls>", "\"tabs\"", "scripting", "webRequest", "cookies", "history", "x.com", "twitter.com"]) {
      expect(text).not.toContain(broad);
    }
  });

  it("can be granted access to every site address the settings page accepts, and nothing on plain http elsewhere", () => {
    for (const input of ["https://intelligence.legiit.com", "https://preview-1.vercel.app:8443", "http://localhost:3000", "http://127.0.0.1:8080", "https://localhost"]) {
      const result = normalizeBaseUrl(input);
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      const probe = `${result.baseUrl}/api/v1/me`;
      expect(manifest.optional_host_permissions.some((pattern) => matchesPattern(pattern, probe))).toBe(true);
      expect(originPattern(result.baseUrl)).toBe(`${result.baseUrl}/*`);
    }
    expect(manifest.optional_host_permissions.some((pattern) => matchesPattern(pattern, "http://example.com/api/v1/me"))).toBe(false);
  });

  it("has a strict content security policy", () => {
    const csp = manifest.content_security_policy.extension_pages;
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toMatch(/unsafe-/);
    const scriptSrc = csp.split(";").map((part) => part.trim()).find((part) => part.startsWith("script-src"));
    expect(scriptSrc).toBe("script-src 'self'");
  });

  it("points only at files that exist", () => {
    const referenced = [
      ...Object.values(manifest.icons),
      ...Object.values(manifest.action.default_icon),
      manifest.action.default_popup,
      manifest.background.service_worker,
      manifest.options_ui.page,
    ];
    for (const file of referenced) expect(existsSync(join(EXTENSION_DIR, file)), file).toBe(true);
    expect(manifest.background.type).toBe("module");
  });
});

describe("pages", () => {
  for (const page of ["popup.html", "options.html"]) {
    const html = readFileSync(join(EXTENSION_DIR, page), "utf8");

    it(`${page} loads only its own files, with no inline script, style or handlers`, () => {
      for (const [, ref] of html.matchAll(/(?:src|href)="([^"#][^"]*)"/g)) {
        expect(ref).not.toMatch(/^[a-z]+:/i);
        expect(existsSync(join(EXTENSION_DIR, ref)), ref).toBe(true);
      }
      expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
      expect(html).not.toMatch(/\sstyle="/);
      expect(html).not.toMatch(/\son[a-z]+="/i);
      expect(html).toContain('<html lang="en">');
    });

    it(`${page} uses plain customer wording`, () => {
      const text = html
        .replace(/<svg[\s\S]*?<\/svg>/g, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ");
      expectPlainWording(text);
    });
  }

  it("every message the extension shows uses plain customer wording", () => {
    const messages = Object.values(MESSAGES).map((value) => (typeof value === "function" ? value("someone") : value));
    for (const message of messages) expectPlainWording(message);
  });
});

/** common.md "CUSTOMER-FACING WORDING": words customers never see. */
function expectPlainWording(text: string) {
  const banned = [
    /\bgrok\b/i,
    /\bxai\b/i,
    /\bmodels?\b/i,
    /\bprompts?\b/i,
    /\btokens?\b/i,
    /\bjobs?\b/i,
    /\bqueues?\b/i,
    /\bworkers?\b/i,
    /\bpipelines?\b/i,
    /\bschemas?\b/i,
    /\bprovider\b/i,
    /\bingest/i,
    /\bcorpus\b/i,
    /\boutliers?\b/i,
    /\bbaselines?\b/i,
    /\b(?:un)?qualified\b/i,
    /real-time/i,
    /\ball posts\b/i,
    /\bverified\b/i,
    /\bguaranteed?\b/i,
  ];
  for (const word of banned) expect(text, `"${word.source}" in: ${text.slice(0, 120)}`).not.toMatch(word);
}

/* ------------------------------------------------------------------------------------------------
 * Icons
 * ---------------------------------------------------------------------------------------------- */

/** Pixels of an 8-bit RGBA PNG written without filtering (as the icon tool writes them). */
function decodePng(bytes: Buffer): { width: number; height: number; rgba: Uint8Array } {
  expect(bytes.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  let at = 8;
  let width = 0;
  let height = 0;
  const idat: Buffer[] = [];
  while (at < bytes.length) {
    const length = bytes.readUInt32BE(at);
    const type = bytes.toString("ascii", at + 4, at + 8);
    const data = bytes.subarray(at + 8, at + 8 + length);
    expect(bytes.readUInt32BE(at + 8 + length)).toBe(crc32(bytes.subarray(at + 4, at + 8 + length)));
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      expect([data[8], data[9]]).toEqual([8, 6]);
    }
    if (type === "IDAT") idat.push(data);
    at += 12 + length;
  }
  const rows = inflateSync(Buffer.concat(idat));
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    expect(rows[y * (width * 4 + 1)]).toBe(0);
    rgba.set(rows.subarray(y * (width * 4 + 1) + 1, (y + 1) * (width * 4 + 1)), y * width * 4);
  }
  return { width, height, rgba };
}

describe("icons", () => {
  it("are PNGs of the declared sizes, rendered from the Legiit mark by the icon tool", () => {
    for (const size of ICON_SIZES) {
      expect(manifest.icons[String(size)]).toBe(`icons/icon-${size}.png`);
      const png = decodePng(readFileSync(join(EXTENSION_DIR, "icons", `icon-${size}.png`)));
      expect([png.width, png.height]).toEqual([size, size]);
      expect(Buffer.from(png.rgba).equals(Buffer.from(renderIcon(size)))).toBe(true);
    }
  });

  it("show the gradient chevron on the dark square with transparent rounded corners", () => {
    const size = 128;
    const pixels = renderIcon(size);
    const at = (x: number, y: number) => Array.from(pixels.subarray((y * size + x) * 4, (y * size + x) * 4 + 4));
    expect(at(0, 0)[3]).toBe(0);
    expect(at(64, 8)).toEqual([0x10, 0x18, 0x28, 255]);
    const left = at(30, 64);
    const right = at(98, 64);
    expect(left[3]).toBe(255);
    expect(right[3]).toBe(255);
    // Purple on the left, pink on the right.
    expect(left[2]).toBeGreaterThan(left[0]);
    expect(right[0]).toBeGreaterThan(right[2]);
  });
});

/* ------------------------------------------------------------------------------------------------
 * The download
 * ---------------------------------------------------------------------------------------------- */

type ZipRead = { name: string; method: number; data: Buffer; externalMode: number };

/** A minimal ZIP reader: central directory → local headers → stored or deflated data, CRC checked. */
function readZip(zip: Buffer): ZipRead[] {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(end).toBeGreaterThan(0);
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const out: ZipRead[] = [];
  for (let i = 0; i < count; i++) {
    expect(zip.readUInt32LE(at)).toBe(0x02014b50);
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const compressedSize = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const externalMode = zip.readUInt32LE(at + 38) >>> 16;
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    expect(zip.readUInt32LE(local)).toBe(0x04034b50);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const raw = zip.subarray(start, start + compressedSize);
    const data = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    expect(data.length).toBe(size);
    expect(crc32(data)).toBe(crc);
    out.push({ name, method, data, externalMode });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return out;
}

describe("zip", () => {
  it("round-trips stored and deflated files with folder entries", () => {
    const text = Buffer.from("hello ".repeat(200));
    const random = Buffer.from(Array.from({ length: 64 }, (_, i) => (i * 97) % 251));
    const entries = readZip(buildZip([{ name: "a/b/c.txt", data: text }, { name: "a/x.bin", data: random }]));
    expect(entries.map((entry) => entry.name)).toEqual(["a/", "a/b/", "a/b/c.txt", "a/x.bin"]);
    expect(entries[2].method).toBe(8);
    expect(entries[2].data.equals(text)).toBe(true);
    expect(entries[3].data.equals(random)).toBe(true);
    expect(entries[0].externalMode & 0o170000).toBe(0o040000);
    expect(entries[2].externalMode & 0o777).toBe(0o644);
  });

  it("refuses names that could escape the folder", () => {
    for (const name of ["../evil.js", "/abs.js", "a/../../b", "a\\b"]) {
      expect(() => buildZip([{ name, data: Buffer.from("x") }])).toThrow();
    }
  });

  it("is deterministic", () => {
    expect(packageExtension().equals(packageExtension())).toBe(true);
  });

  it("packages every extension file, inside one folder, and leaves out the development tools", () => {
    const files = listExtensionFiles();
    expect(files).toContain("manifest.json");
    expect(files).toContain("README.md");
    expect(files.some((file) => file.startsWith("tools/"))).toBe(false);
    expect(files.some((file) => file.split("/").some((part) => part.startsWith(".")))).toBe(false);
    const names = readZip(packageExtension())
      .filter((entry) => !entry.name.endsWith("/"))
      .map((entry) => entry.name);
    expect(names).toEqual(files.map((file) => `${ARCHIVE_FOLDER}/${file}`));
  });

  it("the download in public/downloads matches the extension source (run node scripts/extension/zip.mjs after a change)", () => {
    expect(existsSync(OUTPUT_FILE)).toBe(true);
    const published = readZip(readFileSync(OUTPUT_FILE));
    const current = readZip(packageExtension());
    expect(published.map((entry) => entry.name)).toEqual(current.map((entry) => entry.name));
    for (let i = 0; i < current.length; i++) {
      expect(published[i].data.equals(current[i].data), current[i].name).toBe(true);
    }
  });
});
