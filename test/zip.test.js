import test from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import { openZip, parseResourceManifest, ZipError } from "../src/zip.js";

// Minimal ZIP builder for fixtures (no ZIP64, supports stored + deflate).
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(files, { zip64 = false, comment = "" } = {}) {
  const enc = new TextEncoder();
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const file of files) {
    const name = enc.encode(file.name);
    const raw = typeof file.data === "string" ? enc.encode(file.data) : file.data;
    const method = file.method ?? 0;
    const body = method === 8 ? new Uint8Array(deflateRawSync(raw)) : raw;
    const flags = file.flags ?? 0;
    const crc = crc32(raw);
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, body.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    locals.push(local, body);

    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, body.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);
    centrals.push(central);
    offset += local.length + body.length;
  }
  const cdSize = centrals.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22 + comment.length);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, zip64 ? 0xffffffff : offset, true);
  if (comment) {
    const commentBytes = enc.encode(comment);
    ev.setUint16(20, commentBytes.length, true);
    eocd.set(commentBytes, 22);
  }
  const out = [...locals, ...centrals, eocd];
  const total = out.reduce((n, c) => n + c.length, 0);
  const result = new Uint8Array(total);
  let p = 0;
  for (const chunk of out) {
    result.set(chunk, p);
    p += chunk.length;
  }
  return result;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

test("openZip reads stored and deflated entries", async () => {
  const zipBytes = buildZip([
    { name: "stored.bin", data: "hello stored", method: 0 },
    { name: "deflated.bin", data: "hello deflate ".repeat(20), method: 8 },
    { name: "dir/", data: "", method: 0 },
  ]);
  const zip = await openZip(zipBytes);
  assert.deepEqual(zip.names.sort(), ["deflated.bin", "stored.bin"]);
  assert.equal(zip.has("dir/"), false);
  assert.equal(dec.decode(await zip.read("stored.bin")), "hello stored");
  assert.equal(dec.decode(await zip.read("deflated.bin")), "hello deflate ".repeat(20));
  await assert.rejects(() => zip.read("nope.bin"), ZipError);
});

test("openZip rejects ZIP64, encrypted, and unsupported methods", async () => {
  await assert.rejects(() => openZip(buildZip([{ name: "a", data: "x" }], { zip64: true })), /ZIP64/);
  await assert.rejects(
    () => openZip(buildZip([{ name: "a", data: "x", flags: 0x0001 }])),
    /Encrypted/,
  );
  await assert.rejects(
    () => openZip(buildZip([{ name: "a", data: "x", method: 12 }])),
    /Unsupported compression method 12/,
  );
  await assert.rejects(() => openZip(enc.encode("not a zip")), /Not a ZIP file/);
});

test("openZip handles archive comment", async () => {
  const zip = await openZip(buildZip([{ name: "a.bin", data: "A" }], { comment: "built by test" }));
  assert.equal(dec.decode(await zip.read("a.bin")), "A");
});

function manifestZip(manifest, files = {}) {
  const entries = [{ name: "resources.json", data: JSON.stringify(manifest), method: 0 }];
  for (const [name, data] of Object.entries(files)) {
    entries.push({ name, data, method: 8 });
  }
  return buildZip(entries);
}

test("parseResourceManifest returns resources and obsolete entries", async () => {
  const zipBytes = manifestZip(
    {
      resources: [
        { filename: "teko.bin", path: "/fonts/teko.bin" },
        { filename: "nav.bin", path: "/images/nav.bin" },
      ],
      obsolete_files: [{ path: "/old.bin", since: "1.11.0" }],
    },
    { "teko.bin": "TEKO", "nav.bin": "NAVIGATION" },
  );
  const bundle = await parseResourceManifest(zipBytes);
  assert.equal(bundle.resources.length, 2);
  assert.deepEqual(
    bundle.resources.map((r) => [r.filename, r.path, dec.decode(r.data)]),
    [
      ["teko.bin", "/fonts/teko.bin", "TEKO"],
      ["nav.bin", "/images/nav.bin", "NAVIGATION"],
    ],
  );
  assert.deepEqual(bundle.obsolete, [{ path: "/old.bin", since: "1.11.0" }]);
  assert.equal(bundle.resources.some((r) => r.filename === "resources.json"), false);
});

test("parseResourceManifest rejects missing resources.json", async () => {
  const zipBytes = buildZip([{ name: "teko.bin", data: "TEKO" }]);
  await assert.rejects(() => parseResourceManifest(zipBytes), /does not contain resources\.json/);
});

test("parseResourceManifest rejects missing package file", async () => {
  const zipBytes = manifestZip(
    { resources: [{ filename: "missing.bin", path: "/fonts/missing.bin" }] },
    { "teko.bin": "TEKO" },
  );
  await assert.rejects(() => parseResourceManifest(zipBytes), /missing package file: missing\.bin/);
});

test("parseResourceManifest treats absent obsolete_files as empty", async () => {
  const zipBytes = manifestZip({ resources: [{ filename: "t.bin", path: "/t.bin" }] }, { "t.bin": "T" });
  const bundle = await parseResourceManifest(zipBytes);
  assert.deepEqual(bundle.obsolete, []);
});

test("parseResourceManifest rejects malformed manifests", async () => {
  const bad = async (manifest, pattern, files = {}) =>
    assert.rejects(() => parseResourceManifest(manifestZip(manifest, files)), pattern);
  await bad({}, /"resources" must be an array/);
  await bad({ resources: "nope" }, /"resources" must be an array/);
  await bad({ resources: [{}] }, /\.filename must be a non-empty string/);
  await bad({ resources: [{ filename: "a.bin" }] }, /resources\[0\]\.path must be a non-empty string/, { "a.bin": "A" });
  await bad({ resources: [{ filename: "a.bin", path: "fonts/a.bin" }] }, /Invalid resources\[0\]\.path/, { "a.bin": "A" });
  await bad({ resources: [{ filename: "a.bin", path: "/fonts/../a.bin" }] }, /Invalid resources\[0\]\.path/, { "a.bin": "A" });
  await bad(
    { resources: [], obsolete_files: [{}] },
    /obsolete_files\[0\]\.path must be a non-empty string/,
  );
  await bad({ resources: [], obsolete_files: [{ path: "/x.bin", since: 1 }] }, /\.since must be a string/);
  await assert.rejects(
    () => parseResourceManifest(buildZip([{ name: "resources.json", data: "{not json" }])),
    /Invalid resources\.json/,
  );
});
