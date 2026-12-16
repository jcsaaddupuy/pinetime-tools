import test from "node:test";
import assert from "node:assert/strict";
import {
  Cmd,
  Status,
  FsStatusError,
  encodePath,
  normalizePath,
  parentDir,
  encodeWriteHeader,
  encodeWriteData,
  encodeDelete,
  encodeMkdir,
  encodeReadHeader,
  encodeReadPacing,
  parseReadResponse,
  parseWriteResponse,
  parseStatusResponse,
  formatStatus,
  lfsErrorMessage,
  isSuccess,
} from "../src/protocol.js";

const hex = (u8) => Buffer.from(u8).toString("hex");
const fromHex = (h) => new Uint8Array(Buffer.from(h, "hex"));
const u8 = (s) => new TextEncoder().encode(s);

test("encodeWriteHeader matches byte-exact fixture", () => {
  const packet = encodeWriteHeader("/fonts/teko.bin", { offset: 0, totalSize: 0x01020304, modTimeNs: 0n });
  // 20 fixed bytes: 20 00 0f 00 00000000 0000000000000000 04030201 + 15-byte path
  const expected =
    "20" + "00" + "0f00" + "00000000" + "0000000000000000" + "04030201" + hex(u8("/fonts/teko.bin"));
  assert.equal(hex(packet), expected);
  assert.equal(packet.length, 20 + 15);
});

test("encodeWriteHeader encodes offset and 64-bit mtime little-endian", () => {
  const packet = encodeWriteHeader("/a", { offset: 0x11223344, totalSize: 5, modTimeNs: 0x0102030405060708n });
  const expected =
    "20" + "00" + "0200" + "44332211" + "0807060504030201" + "05000000" + "2f61";
  assert.equal(hex(packet), expected);
});

test("encodeWriteData matches byte-exact fixture", () => {
  const packet = encodeWriteData(0x00000100, new Uint8Array([0xaa, 0xbb, 0xcc]));
  const expected = "22" + "01" + "0000" + "00010000" + "03000000" + "aabbcc";
  assert.equal(hex(packet), expected);
});

test("encodeDelete matches byte-exact fixture", () => {
  const packet = encodeDelete("/x.bin");
  assert.equal(hex(packet), "30" + "00" + "0600" + hex(u8("/x.bin")));
});

test("encodeMkdir matches byte-exact fixture", () => {
  const packet = encodeMkdir("/fonts", { modTimeNs: 0n });
  // 16 fixed: 40 00 0600 00000000 0000000000000000 + path
  assert.equal(hex(packet), "40" + "00" + "0600" + "00000000" + "0000000000000000" + hex(u8("/fonts")));
});

test("encodeReadHeader matches byte-exact fixture", () => {
  const packet = encodeReadHeader("/a.bin", { offset: 0x00000100, chunkSize: 128 });
  const expected = "10" + "00" + "0600" + "00010000" + "80000000" + hex(u8("/a.bin"));
  assert.equal(hex(packet), expected);
  assert.equal(packet.length, 12 + 6);
});

test("encodeReadPacing matches byte-exact fixture", () => {
  const packet = encodeReadPacing(0x00000100, 64);
  assert.equal(hex(packet), "12" + "01" + "0000" + "00010000" + "40000000");
  assert.equal(packet.length, 12);
});

test("parseReadResponse parses 0x11 header + chunk and flags truncation", () => {
  const full = fromHex("11" + "01" + "0000" + "00010000" + "03000000" + "02000000" + "aabb");
  const res = parseReadResponse(full);
  assert.deepEqual(
    { ...res, data: [...res.data] },
    { command: 0x11, status: 1, success: true, offset: 256, totalLen: 3, chunkLen: 2, data: [0xaa, 0xbb], truncated: false },
  );
  const cut = full.slice(0, 17); // only one data byte delivered
  const res2 = parseReadResponse(cut);
  assert.equal(res2.truncated, true);
  assert.deepEqual([...res2.data], [0xaa]);
  assert.throws(() => parseReadResponse(new Uint8Array(15)), /Short 0x11 response/);
  assert.throws(() => parseReadResponse(fromHex("21" + "00".repeat(15))), /Unexpected command/);
});

test("parseWriteResponse parses packed 20-byte 0x21 response", () => {
  const raw = fromHex("21" + "01" + "0000" + "00010000" + "0807060504030201" + "10270000");
  const res = parseWriteResponse(raw);
  assert.deepEqual(res, {
    command: Cmd.WRITE_RESPONSE,
    status: 1,
    success: true,
    offset: 0x100,
    modTime: 0x0102030405060708n,
    freespace: 0x2710,
  });
});

test("parseWriteResponse decodes negative LittleFS status", () => {
  const raw = fromHex("21" + "e2" + "0000" + "00000000" + "0000000000000000" + "00000000");
  const res = parseWriteResponse(raw);
  assert.equal(res.status, -30);
  assert.equal(res.success, false);
  assert.equal(formatStatus(res.status), "Unknown LittleFS error (LittleFS -30)");
});

test("parseWriteResponse rejects short payload and wrong command", () => {
  assert.throws(() => parseWriteResponse(new Uint8Array(19)), /Short 0x21 response/);
  assert.throws(() => parseWriteResponse(fromHex("51" + "00".repeat(19))), /Unexpected command/);
});

test("parseStatusResponse parses mkdir/delete responses", () => {
  assert.deepEqual(parseStatusResponse(fromHex("41" + "01" + "00".repeat(14)), Cmd.MKDIR_STATUS), {
    command: 0x41,
    status: 1,
    success: true,
  });
  assert.equal(parseStatusResponse(fromHex("31" + "fe"), Cmd.DELETE_STATUS).status, -2);
  assert.throws(() => parseStatusResponse(fromHex("31"), Cmd.DELETE_STATUS), /Short status/);
});

test("status helpers: success is 0x01, errors map to messages", () => {
  assert.equal(isSuccess(1), true);
  assert.equal(isSuccess(0), false);
  assert.equal(formatStatus(1), "success");
  assert.equal(formatStatus(-2), "No such file or directory (LittleFS -2)");
  assert.equal(formatStatus(-28), "No space left on device (LittleFS -28)");
  assert.equal(lfsErrorMessage(1234), "Unknown LittleFS error");
  const err = new FsStatusError(-17, "mkdir /fonts");
  assert.match(err.message, /mkdir \/fonts: File or directory exists \(LittleFS -17\)/);
});

test("path validation and normalization", () => {
  assert.equal(normalizePath("/"), "/");
  assert.equal(normalizePath("/fonts/teko.bin"), "/fonts/teko.bin");
  assert.equal(normalizePath("//fonts//teko.bin"), "/fonts/teko.bin");
  assert.equal(parentDir("/fonts/teko.bin"), "/fonts");
  assert.equal(parentDir("/teko.bin"), "/");
  assert.equal(parentDir("/"), "/");
  assert.throws(() => normalizePath("fonts/teko.bin"), /absolute/);
  assert.throws(() => normalizePath(""), /non-empty/);
  assert.throws(() => normalizePath("/fonts/../x"), /\.\./);
  assert.throws(() => normalizePath("/a\0b"), /NUL/);
});

test("path length boundary: 255 bytes accepted, 256 rejected", () => {
  const p255 = "/" + "a".repeat(254);
  assert.equal(encodePath(p255).bytes.length, 255);
  const p256 = "/" + "a".repeat(255);
  assert.throws(() => encodePath(p256), /too long/);
  // UTF-8 multibyte counted in bytes, not characters
  const multi = "/" + "\u00e9".repeat(128); // 1 + 256 bytes
  assert.throws(() => encodePath(multi), /too long/);
});

test("empty file: write header with totalSize 0 and no data chunks", () => {
  const packet = encodeWriteHeader("/empty.bin", { totalSize: 0 });
  assert.equal(new DataView(packet.buffer).getUint32(16, true), 0);
  const res = parseWriteResponse(fromHex("21" + "01" + "0000" + "00000000" + "0000000000000000" + "00000000"));
  assert.equal(res.success, true);
  assert.equal(res.freespace, 0);
});

test("freespace zero response is parsed as zero, not as an error", () => {
  const res = parseWriteResponse(fromHex("21" + "01" + "0000" + "00000000" + "0000000000000000" + "00000000"));
  assert.equal(res.freespace, 0);
  assert.equal(res.success, true);
});

test("unknown status code formats raw number", () => {
  assert.equal(formatStatus(0), "Unknown LittleFS error (LittleFS 0)");
  assert.equal(formatStatus(42), "Unknown LittleFS error (LittleFS 42)");
});
