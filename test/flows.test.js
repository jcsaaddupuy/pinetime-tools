import test from "node:test";
import assert from "node:assert/strict";
import { BleFsClient } from "../src/ble-fs.js";
import { applyResourceBundle, joinWatchPath, uploadFiles, verifyResourceBundle, compareBytes } from "../src/flows.js";
import { Cmd } from "../src/protocol.js";
import { createFakeWatch, response21 } from "./fake-watch.js";

const bytes = (text) => new TextEncoder().encode(text);

async function setup(watchOptions = {}) {
  const watch = createFakeWatch(watchOptions);
  const client = new BleFsClient({ transport: watch.transport, timeoutMs: 200, onLog: () => {} });
  await client.init();
  return { watch, client };
}

test("joinWatchPath builds and validates paths", () => {
  assert.equal(joinWatchPath("/", "a.bin"), "/a.bin");
  assert.equal(joinWatchPath("/fonts/", "teko.bin"), "/fonts/teko.bin");
  assert.equal(joinWatchPath("/fonts", "teko.bin"), "/fonts/teko.bin");
  assert.throws(() => joinWatchPath("fonts", "a.bin"), /absolute/);
  assert.throws(() => joinWatchPath("/fonts", "a/b.bin"), /Invalid file name/);
  assert.throws(() => joinWatchPath("/fonts", ".."), /Invalid file name/);
  assert.throws(() => joinWatchPath("/fonts", ""), /non-empty/);
});

test("uploadFiles uploads a multi-file batch to the target directory", async () => {
  const { watch, client } = await setup();
  const updates = [];
  const files = [
    { name: "one.txt", data: bytes("first") },
    { name: "two.txt", data: bytes("second file") },
  ];
  const { results, stopped } = await uploadFiles(client, files, {
    targetDir: "/fonts",
    onUpdate: (entry) => updates.push(`${entry.name}:${entry.status}:${entry.bytesSent}`),
  });
  assert.equal(stopped, false);
  assert.deepEqual(results.map((r) => [r.name, r.path, r.status, r.bytesSent, r.error]), [
    ["one.txt", "/fonts/one.txt", "done", 5, null],
    ["two.txt", "/fonts/two.txt", "done", 11, null],
  ]);
  assert.ok(watch.state.dirs.has("/fonts"));
  assert.equal(new TextDecoder().decode(watch.file("/fonts/one.txt")), "first");
  assert.equal(new TextDecoder().decode(watch.file("/fonts/two.txt")), "second file");
  assert.ok(updates.includes("one.txt:uploading:0"));
  assert.ok(updates.includes("one.txt:done:5"));
  assert.ok(updates.includes("two.txt:done:11"));
});

test("uploadFiles stops at the first failure and keeps remaining files not started", async () => {
  const { watch, client } = await setup();
  watch.state.response = (packet, state, def) => {
    if (packet[0] !== Cmd.WRITE_HEADER) return undefined;
    const pathLen = new DataView(packet.buffer).getUint16(2, true);
    const path = new TextDecoder().decode(packet.subarray(20, 20 + pathLen));
    return path === "/two.txt" ? response21(-28, 0, 0) : def;
  };
  const files = [
    { name: "one.txt", data: bytes("1") },
    { name: "two.txt", data: bytes("2") },
    { name: "three.txt", data: bytes("3") },
  ];
  const { results, stopped } = await uploadFiles(client, files, { targetDir: "/" });
  assert.equal(stopped, true);
  assert.equal(results[0].status, "done");
  assert.equal(results[1].status, "failed");
  assert.match(results[1].error, /No space left on device/);
  assert.equal(results[2].status, "not_started");
  assert.equal(watch.file("/three.txt"), undefined);
});

test("uploadFiles rejects an invalid target directory up front", async () => {
  const { client } = await setup();
  await assert.rejects(() => uploadFiles(client, [{ name: "a.bin", data: bytes("a") }], { targetDir: "fonts" }), /Invalid target directory/);
});

test("uploadFiles marks a file failed on an invalid file name and stops", async () => {
  const { client } = await setup();
  const { results, stopped } = await uploadFiles(client, [{ name: "bad/name.bin", data: bytes("x") }, { name: "ok.bin", data: bytes("y") }]);
  assert.equal(stopped, true);
  assert.equal(results[0].status, "failed");
  assert.match(results[0].error, /Invalid file name/);
  assert.equal(results[1].status, "not_started");
});

function sampleBundle() {
  return {
    resources: [
      { filename: "teko.bin", path: "/fonts/teko.bin", data: bytes("TEKO") },
      { filename: "nav.bin", path: "/images/nav.bin", data: bytes("NAV") },
    ],
    obsolete: [
      { path: "/old.bin", since: "1.11.0" },
      { path: "/missing.bin", since: "1.11.0" },
    ],
  };
}

test("applyResourceBundle uploads resources then deletes obsolete files", async () => {
  const { watch, client } = await setup({ files: { "/old.bin": bytes("old") } });
  const updates = [];
  const { entries, stopped } = await applyResourceBundle(client, sampleBundle(), {
    onUpdate: (_entry, all) => updates.push(all.map((e) => e.status).join(",")),
  });
  assert.equal(stopped, false);
  assert.deepEqual(entries.map((e) => [e.kind, e.path, e.status]), [
    ["resource", "/fonts/teko.bin", "done"],
    ["resource", "/images/nav.bin", "done"],
    ["obsolete", "/old.bin", "deleted"],
    ["obsolete", "/missing.bin", "absent"],
  ]);
  assert.equal(new TextDecoder().decode(watch.file("/fonts/teko.bin")), "TEKO");
  assert.equal(new TextDecoder().decode(watch.file("/images/nav.bin")), "NAV");
  assert.equal(watch.file("/old.bin"), undefined);
  // manifest is never written
  assert.equal(watch.file("/resources.json"), undefined);
  assert.equal(watch.writesOf(Cmd.WRITE_HEADER).length, 2);
  assert.equal(watch.writesOf(Cmd.DELETE).length, 2);
  // uploads happen before deletions
  const cmds = watch.state.writes.map((p) => p[0]);
  assert.ok(cmds.lastIndexOf(Cmd.WRITE_DATA) < cmds.indexOf(Cmd.DELETE));
  assert.ok(updates.length > 0);
});

test("applyResourceBundle stops at the first failure and skips later entries", async () => {
  const { watch, client } = await setup({ files: { "/old.bin": bytes("old") } });
  watch.state.response = (packet, state, def) => {
    if (packet[0] !== Cmd.WRITE_HEADER) return undefined;
    const pathLen = new DataView(packet.buffer).getUint16(2, true);
    const path = new TextDecoder().decode(packet.subarray(20, 20 + pathLen));
    return path === "/images/nav.bin" ? response21(-28, 0, 0) : def;
  };
  const { entries, stopped } = await applyResourceBundle(client, sampleBundle());
  assert.equal(stopped, true);
  assert.deepEqual(entries.map((e) => e.status), ["done", "failed", "not_started", "not_started"]);
  assert.match(entries[1].error, /No space left on device/);
  // obsolete deletions never ran
  assert.equal(watch.writesOf(Cmd.DELETE).length, 0);
  assert.ok(watch.file("/old.bin") !== undefined);
});

test("compareBytes reports first differing offset or -1", () => {
  assert.equal(compareBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3])), -1);
  assert.equal(compareBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 9, 3])), 1);
  assert.equal(compareBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2])), 2);
});

test("verifyResourceBundle reports byte-identical, mismatched, and missing files", async () => {
  const bundle = {
    resources: [
      { filename: "a.bin", path: "/fonts/a.bin", data: bytes("AAAA") },
      { filename: "b.bin", path: "/fonts/b.bin", data: bytes("BBBBBB") },
    ],
    obsolete: [],
  };
  const watch = createFakeWatch({ files: { "/fonts/a.bin": bytes("AAAA"), "/fonts/b.bin": bytes("BBXBXX") } });
  const { client } = await setup({ files: { "/fonts/a.bin": bytes("AAAA"), "/fonts/b.bin": bytes("BBXBXX") } });
  // setup() creates its own watch; align by using setup's watch
  const { entries, stopped } = await verifyResourceBundle(client, bundle);
  assert.equal(stopped, true);
  assert.equal(entries[0].status, "ok");
  assert.equal(entries[1].status, "mismatch");
  assert.equal(entries[1].firstDiffOffset, 2);
  assert.match(entries[1].error, /First difference at byte offset 2/);
  void watch;
});

test("verifyResourceBundle marks missing files and stops on first failure", async () => {
  const { client } = await setup({ files: { "/fonts/a.bin": bytes("AAAA") } });
  const bundle = {
    resources: [
      { filename: "a.bin", path: "/fonts/a.bin", data: bytes("AAAA") },
      { filename: "gone.bin", path: "/fonts/gone.bin", data: bytes("X") },
      { filename: "later.bin", path: "/later.bin", data: bytes("Y") },
    ],
    obsolete: [],
  };
  const { entries, stopped } = await verifyResourceBundle(client, bundle);
  assert.equal(stopped, true);
  assert.deepEqual(entries.map((e) => e.status), ["ok", "missing", "not_started"]);
});

test("applyResourceBundle handles an empty bundle", async () => {
  const { client } = await setup();
  const { entries, stopped } = await applyResourceBundle(client, { resources: [], obsolete: [] });
  assert.equal(stopped, false);
  assert.deepEqual(entries, []);
});
