import test from "node:test";
import assert from "node:assert/strict";
import {
  BleFsClient,
  BleFsError,
  WATCH_SETTING_HINT,
  connectWebBluetooth,
  explainBleError,
} from "../src/ble-fs.js";
import { Cmd, FsStatusError } from "../src/protocol.js";
import {
  MOTION_SERVICE_UUID,
  HEART_RATE_SERVICE_UUID,
  BATTERY_SERVICE_UUID,
} from "../src/sensors-ble.js";
import { createFakeWatch, gattError, response21, statusResponse } from "./fake-watch.js";

const bytes = (n, fill = 0) => new Uint8Array(n).fill(fill);

function makeClient(watch, opts = {}) {
  const logs = [];
  const client = new BleFsClient({
    transport: watch.transport,
    onLog: (m) => logs.push(m),
    timeoutMs: opts.timeoutMs ?? 200,
    ...opts,
  });
  return { client, logs };
}

test("init reads FS version and device info", async () => {
  const watch = createFakeWatch({ version: 4 });
  const { client, logs } = makeClient(watch);
  const info = await client.init();
  assert.equal(info.version, 4);
  assert.equal(client.version, 4);
  assert.equal(info.deviceInfo.model, "PineTime");
  assert.equal(client.connected, true);
  assert.ok(logs.some((l) => /FS protocol version 4/.test(l)));
});

test("init maps SecurityError on version read to watch-setting hint", async () => {
  const err = new Error("GATT operation failed");
  err.name = "SecurityError";
  const watch = createFakeWatch({ readVersionError: err });
  const { client } = makeClient(watch);
  await assert.rejects(() => client.init(), (e) => {
    assert.ok(e instanceof BleFsError);
    assert.match(e.message, /Settings > Firmware & files/);
    assert.equal(e.hint, WATCH_SETTING_HINT);
    return true;
  });
});

test("ensureDir creates nested dirs and tolerates existing directories", async () => {
  const watch = createFakeWatch();
  const { client } = makeClient(watch);
  await client.init();
  await client.ensureDir("/fonts/sub");
  assert.ok(watch.state.dirs.has("/fonts"));
  assert.ok(watch.state.dirs.has("/fonts/sub"));
  assert.equal(watch.writesOf(Cmd.MKDIR).length, 2);
  await client.ensureDir("/fonts/sub"); // exists -> -17 tolerated
  assert.equal(watch.writesOf(Cmd.MKDIR).length, 4);
  await client.ensureDir("/"); // no-op
  assert.equal(watch.writesOf(Cmd.MKDIR).length, 4);
});

test("ensureDir throws on other mkdir failures", async () => {
  const watch = createFakeWatch();
  watch.state.response = (packet) =>
    packet[0] === Cmd.MKDIR ? statusResponse(Cmd.MKDIR_STATUS, -28) : undefined;
  const { client } = makeClient(watch);
  await client.init();
  await assert.rejects(() => client.ensureDir("/fonts"), (e) => {
    assert.ok(e instanceof FsStatusError);
    assert.equal(e.status, -28);
    return true;
  });
});

test("deleteFile reports deleted, missing, and hard failures", async () => {
  const watch = createFakeWatch({ files: { "/old.bin": bytes(3) } });
  const { client } = makeClient(watch);
  await client.init();
  assert.deepEqual(await client.deleteFile("/old.bin"), { path: "/old.bin", deleted: true, missing: false });
  assert.deepEqual(await client.deleteFile("/old.bin"), { path: "/old.bin", deleted: false, missing: true });
  watch.state.response = (packet) =>
    packet[0] === Cmd.DELETE ? statusResponse(Cmd.DELETE_STATUS, -20, 2) : undefined;
  await assert.rejects(() => client.deleteFile("/x"), /Not a directory \(LittleFS -20\)/);
});

test("writeFile uploads header + chunks with locally tracked offsets and progress", async () => {
  const watch = createFakeWatch();
  const { client } = makeClient(watch);
  await client.init();
  const data = Uint8Array.from({ length: 300 }, (_, i) => i % 256);
  const progress = [];
  const res = await client.writeFile("/fonts/data.bin", data, { onProgress: (sent, total) => progress.push([sent, total]) });

  assert.deepEqual(res, { path: "/fonts/data.bin", bytesWritten: 300, chunkSize: 160 });
  assert.deepEqual(watch.chunkOffsets(), [0, 160]);
  assert.deepEqual(watch.chunkLengths(), [160, 140]);
  assert.deepEqual(progress, [[160, 300], [300, 300]]);
  // every write stays inside a single ATT write at MTU 185 (payload 182)
  for (const packet of watch.writesOf(Cmd.WRITE_DATA)) {
    assert.ok(packet.length <= 172, `chunk packet ${packet.length} bytes must fit one ATT write`);
  }
  assert.deepEqual([...watch.file("/fonts/data.bin")], [...data]);
  // parent dir created before header
  const commands = watch.state.writes.map((p) => p[0]);
  assert.deepEqual(commands, [Cmd.MKDIR, Cmd.WRITE_HEADER, Cmd.WRITE_DATA, Cmd.WRITE_DATA]);
});

test("writeFile handles an empty file with header only and freespace 0", async () => {
  const watch = createFakeWatch();
  const { client } = makeClient(watch);
  await client.init();
  const res = await client.writeFile("/empty.bin", new Uint8Array(0));
  assert.equal(res.bytesWritten, 0);
  assert.equal(watch.writesOf(Cmd.WRITE_DATA).length, 0);
  assert.equal(watch.writesOf(Cmd.WRITE_HEADER).length, 1);
  assert.equal(watch.file("/empty.bin").length, 0);
});

test("writeFile halves chunk size on GATT write rejection and resumes at same offset", async () => {
  const watch = createFakeWatch({
    writeError: (packet) => {
      if (packet[0] === Cmd.WRITE_DATA && new DataView(packet.buffer).getUint32(8, true) > 100) {
        return gattError();
      }
      return null;
    },
  });
  const { client, logs } = makeClient(watch);
  await client.init();
  const data = Uint8Array.from({ length: 300 }, (_, i) => i % 256);
  const res = await client.writeFile("/data.bin", data);
  assert.equal(res.chunkSize, 80);
  // attempt 1 at 160 bytes is rejected, then retried at the same offset with 80
  assert.deepEqual(watch.chunkOffsets(), [0, 0, 80, 160, 240]);
  assert.deepEqual(watch.chunkLengths(), [160, 80, 80, 80, 60]);
  assert.deepEqual([...watch.file("/data.bin")], [...data]);
  assert.ok(logs.some((l) => /reducing chunk to 80/.test(l)));
});

test("writeFile waits for the GATT write promise before the next command (notification-before-write race)", async () => {
  const watch = createFakeWatch({ notificationBeforeWriteResolves: true });
  const { client } = makeClient(watch, { timeoutMs: 1000 });
  await client.init();
  const data = Uint8Array.from({ length: 300 }, (_, i) => i % 256);
  const res = await client.writeFile("/data.bin", data);
  assert.equal(res.bytesWritten, 300);
  assert.deepEqual(watch.chunkOffsets(), [0, 160]);
  assert.deepEqual([...watch.file("/data.bin")], [...data]);
  // no write was rejected as concurrent
  assert.equal(watch.writesOf(Cmd.WRITE_DATA).length, 2);
});

test("writeFile recovers from a transient GATT rejection and keeps data intact", async () => {
  // Simulates a one-off rejection on the first data chunk; the client falls back
  // to a smaller chunk and still produces the exact file.
  let writes = 0;
  const watch = createFakeWatch({
    notificationBeforeWriteResolves: true,
    writeError: (packet) => {
      writes++;
      if (packet[0] === Cmd.WRITE_DATA && writes === 3) {
        const err = new Error("GATT operation already in progress.");
        err.name = "NetworkError";
        return err;
      }
      return null;
    },
  });
  const { client, logs } = makeClient(watch, { timeoutMs: 1000 });
  await client.init();
  const data = Uint8Array.from({ length: 300 }, (_, i) => i % 256);
  // The first data chunk write (write #2 overall) fails once; client halves chunk
  // and retries - it must still complete with intact data.
  const res = await client.writeFile("/data.bin", data);
  assert.equal(res.bytesWritten, 300);
  assert.deepEqual([...watch.file("/data.bin")], [...data]);
  assert.ok(logs.some((l) => /reducing chunk/.test(l)));
});

test("writeFile aborts when minimum chunk size is still rejected", async () => {
  const watch = createFakeWatch({ writeError: (packet) => (packet[0] === Cmd.WRITE_DATA ? gattError() : null) });
  const { client } = makeClient(watch);
  await client.init();
  await assert.rejects(() => client.writeFile("/data.bin", new Uint8Array(16)), (e) => {
    assert.ok(e instanceof BleFsError);
    assert.match(e.message, /minimum chunk size \(8 data bytes\)/);
    assert.match(e.message, /Settings > Firmware & files/);
    assert.equal(e.hint, WATCH_SETTING_HINT);
    return true;
  });
  // attempted chunk sizes 160, 80, 40, 20, 10, 8 and gave up
  assert.equal(watch.writesOf(Cmd.WRITE_DATA).length, 6);
});

test("writeFile aborts with no-space when header reports zero freespace", async () => {
  const watch = createFakeWatch({ freeSpaceTotal: 0 });
  const { client } = makeClient(watch);
  await client.init();
  await assert.rejects(() => client.writeFile("/data.bin", bytes(10)), (e) => {
    assert.ok(e instanceof FsStatusError);
    assert.equal(e.status, -28);
    assert.match(e.message, /No space left on device/);
    return true;
  });
  assert.equal(watch.writesOf(Cmd.WRITE_DATA).length, 0);
});

test("writeFile aborts with no-space when freespace hits zero mid-file", async () => {
  const watch = createFakeWatch();
  let count = 0;
  watch.state.response = (packet, _state, def) => {
    if (packet[0] !== Cmd.WRITE_DATA) return undefined;
    count++;
    if (count === 1) return response21(0x01, 0, 0); // first chunk: 0 freespace, more bytes remain
    return def;
  };
  const { client } = makeClient(watch);
  await client.init();
  await assert.rejects(() => client.writeFile("/data.bin", bytes(300)), (e) => {
    assert.ok(e instanceof FsStatusError);
    assert.equal(e.status, -28);
    return true;
  });
});

test("writeFile treats InfiniTime 1.16.1 uninitialized 0x00 write status as success", async () => {
  const watch = createFakeWatch();
  watch.state.response = (packet, _state, def) => {
    if (packet[0] === Cmd.WRITE_HEADER || packet[0] === Cmd.WRITE_DATA) {
      const offset = packet[0] === Cmd.WRITE_DATA ? new DataView(packet.buffer).getUint32(4, true) : 0;
      const freespace = new DataView(def.buffer).getUint32(16, true);
      return response21(0, offset, freespace); // uninitialized status byte on 1.16.1
    }
    return undefined;
  };
  const { client, logs } = makeClient(watch);
  await client.init();
  const data = Uint8Array.from({ length: 300 }, (_, i) => i % 256);
  const res = await client.writeFile("/fonts/teko.bin", data);
  assert.equal(res.bytesWritten, 300);
  assert.deepEqual(watch.chunkOffsets(), [0, 160]);
  assert.deepEqual([...watch.file("/fonts/teko.bin")], [...data]);
  const warnings = logs.filter((l) => /non-standard success status 0x00/.test(l));
  assert.equal(warnings.length, 1, "warns once about the firmware quirk");
});

test("writeFile tolerates non-standard positive write statuses but still fails on negative ones", async () => {
  const watch = createFakeWatch();
  watch.state.response = (packet) =>
    packet[0] === Cmd.WRITE_DATA ? response21(42, 0, 1000) : undefined;
  const { client } = makeClient(watch);
  await client.init();
  const res = await client.writeFile("/a.bin", new Uint8Array(5));
  assert.equal(res.bytesWritten, 5);
});

test("writeFile propagates LittleFS error statuses from responses", async () => {
  const watch = createFakeWatch();
  watch.state.response = (packet) =>
    packet[0] === Cmd.WRITE_DATA ? response21(-2, 0, 0) : undefined;
  const { client } = makeClient(watch);
  await client.init();
  await assert.rejects(() => client.writeFile("/data.bin", bytes(10)), (e) => {
    assert.ok(e instanceof FsStatusError);
    assert.equal(e.status, -2);
    assert.match(e.message, /No such file or directory/);
    return true;
  });
});

test("writeFile rejects when parent directory cannot be created", async () => {
  const watch = createFakeWatch();
  watch.state.response = (packet) =>
    packet[0] === Cmd.MKDIR ? statusResponse(Cmd.MKDIR_STATUS, -28) : undefined;
  const { client } = makeClient(watch);
  await client.init();
  await assert.rejects(() => client.writeFile("/fonts/a.bin", bytes(5)), /No space left on device/);
  assert.equal(watch.writesOf(Cmd.WRITE_HEADER).length, 0);
});

test("notification dispatcher ignores mismatched command and keeps waiting", async () => {
  const watch = createFakeWatch({ files: { "/x.bin": bytes(1) } });
  const { client, logs } = makeClient(watch, { timeoutMs: 500 });
  await client.init();
  // suppress the default 0x31 response so we control notifications
  watch.state.response = (packet) => (packet[0] === Cmd.DELETE ? null : undefined);
  const promise = client.deleteFile("/x.bin");
  await new Promise((r) => setTimeout(r, 5));
  watch.emit(response21(0x01, 0, 0)); // wrong command while waiting for 0x31
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(logs.some((l) => /Unexpected response command 0x21 while waiting for 0x31/.test(l)));
  watch.emit(statusResponse(Cmd.DELETE_STATUS, 0x01, 2));
  const res = await promise;
  assert.equal(res.deleted, true);
});

test("notification dispatcher times out after the configured delay", async () => {
  const watch = createFakeWatch({ files: { "/x.bin": bytes(1) } });
  watch.state.response = (packet) => (packet[0] === Cmd.DELETE ? null : undefined);
  const { client } = makeClient(watch, { timeoutMs: 30 });
  await client.init();
  await assert.rejects(() => client.deleteFile("/x.bin"), /Timed out after 30 ms waiting for 0x31/);
});

test("notification dispatcher rejects short payloads", async () => {
  const watch = createFakeWatch({ files: { "/x.bin": bytes(1) } });
  watch.state.response = (packet) =>
    packet[0] === Cmd.DELETE ? new Uint8Array([Cmd.DELETE_STATUS]) : undefined; // 1 byte
  const { client } = makeClient(watch, { timeoutMs: 100 });
  await client.init();
  await assert.rejects(() => client.deleteFile("/x.bin"), /Short notification: received 1 bytes, expected at least 2/);
});

test("short 0x21 notification is rejected with the 20-byte expectation", async () => {
  const watch = createFakeWatch();
  watch.state.response = (packet) =>
    packet[0] === Cmd.WRITE_HEADER ? response21(0x01, 0, 100).slice(0, 10) : undefined;
  const { client } = makeClient(watch, { timeoutMs: 100 });
  await client.init();
  await assert.rejects(() => client.writeFile("/a.bin", bytes(4)), /expected at least 20/);
});

test("disconnect rejects the pending request and blocks further commands", async () => {
  const watch = createFakeWatch({ files: { "/x.bin": bytes(1) } });
  watch.state.response = (packet) => (packet[0] === Cmd.DELETE ? null : undefined);
  const { client } = makeClient(watch, { timeoutMs: 500 });
  await client.init();
  const pending = client.deleteFile("/x.bin");
  await new Promise((r) => setTimeout(r, 5));
  watch.disconnect();
  await assert.rejects(() => pending, /Watch disconnected/);
  assert.equal(client.connected, false);
  await assert.rejects(() => client.ensureDir("/fonts"), /Not connected to the watch/);
});

test("unsolicited notifications are logged and ignored", async () => {
  const watch = createFakeWatch();
  const { client, logs } = makeClient(watch);
  await client.init();
  watch.state.notify(response21(0x01, 0, 0));
  assert.ok(logs.some((l) => /Unsolicited notification ignored/.test(l)));
});

test("readFile reads a file in chunks and reports progress", async () => {
  const file = Uint8Array.from({ length: 300 }, (_, i) => i % 256);
  const watch = createFakeWatch({ files: { "/fonts/teko.bin": file } });
  const { client } = makeClient(watch);
  await client.init();
  const progress = [];
  const data = await client.readFile("/fonts/teko.bin", { onProgress: (off, total) => progress.push([off, total]) });
  assert.deepEqual([...data], [...file]);
  assert.deepEqual(progress, [[128, 300], [256, 300], [300, 300]]);
  assert.equal(watch.writesOf(Cmd.READ).length, 1);
  assert.equal(watch.writesOf(Cmd.READ_PACING).length, 2);
});

test("readFile handles empty files and files smaller than the chunk size", async () => {
  const watch = createFakeWatch({ files: { "/empty.bin": new Uint8Array(0), "/small.bin": new Uint8Array([1, 2, 3]) } });
  const { client } = makeClient(watch);
  await client.init();
  assert.deepEqual([...(await client.readFile("/empty.bin"))], []);
  assert.deepEqual([...(await client.readFile("/small.bin"))], [1, 2, 3]);
});

test("readFile surfaces a missing file as LittleFS -2", async () => {
  const watch = createFakeWatch();
  const { client } = makeClient(watch);
  await client.init();
  await assert.rejects(() => client.readFile("/nope.bin"), (e) => {
    assert.ok(e instanceof FsStatusError);
    assert.equal(e.status, -2);
    return true;
  });
});

test("readFile shrinks the read chunk when notifications are truncated", async () => {
  const file = Uint8Array.from({ length: 200 }, (_, i) => (i * 7) % 256);
  const watch = createFakeWatch({ files: { "/big.bin": file }, maxNotificationBytes: 50 });
  const { client, logs } = makeClient(watch);
  await client.init();
  const data = await client.readFile("/big.bin", { chunkSize: 128 });
  assert.deepEqual([...data], [...file]);
  assert.ok(logs.some((l) => /Read notification truncated/.test(l) && /reducing read chunk to 32 bytes/.test(l)));
});

test("explainBleError maps missing service and denied access to the watch hint", () => {
  const notFound = new Error("No service");
  notFound.name = "NotFoundError";
  const e1 = explainBleError(notFound, "connect");
  assert.match(e1.message, /BLE FS service is unavailable/);
  assert.match(e1.message, /Settings > Firmware & files/);

  const denied = new Error("GATT operation failed");
  denied.name = "SecurityError";
  const e2 = explainBleError(denied, "write /a");
  assert.match(e2.message, /file access denied by the watch/);
  assert.equal(e2.hint, WATCH_SETTING_HINT);

  const auth = new Error("ATT error: Insufficient authorization");
  auth.name = "NetworkError";
  assert.match(explainBleError(auth, "write /a").message, /file access denied/);
});

function fakeBluetooth(overrides = {}) {
  const calls = {};
  const bluetooth = {
    async requestDevice(options) {
      calls.requestDevice = options;
      if (overrides.cancelDevice) {
        const err = new Error("User cancelled the requestDevice() chooser.");
        err.name = "NotFoundError";
        throw err;
      }
      return overrides.device ?? makeFakeDevice();
    },
  };
  return { bluetooth, calls };
}

function makeFakeDevice({ disconnectListener } = {}) {
  const listeners = {};
  const value = (bytes) => ({ buffer: bytes.buffer, byteOffset: bytes.byteOffset, byteLength: bytes.byteLength });
  const transferChar = {
    value: null,
    async writeValueWithResponse(bytes) {
      this.value = bytes;
    },
    async startNotifications() {
      return this;
    },
    addEventListener(type, cb) {
      listeners[type] = cb;
    },
  };
  const versionChar = {
    async readValue() {
      const out = new Uint8Array(2);
      new DataView(out.buffer).setUint16(0, 4, true);
      return value(out);
    },
  };
  const infoChars = new Map([
    [0x2a28, "PineTime"],
    [0x2a26, "1.16.1"],
  ]);
  const device = {
    name: "InfiniTime",
    gatt: {
      async connect() {
        return device.gatt.server;
      },
      disconnect() {
        listeners.disconnected = true;
      },
      server: {
        async getPrimaryService(uuid) {
          if (uuid === 0xfebb) {
            return {
              async getCharacteristic(charUuid) {
                if (charUuid === "adaf0100-4669-6c65-5472-616e73666572") return versionChar;
                if (charUuid === "adaf0200-4669-6c65-5472-616e73666572") return transferChar;
                throw Object.assign(new Error("No characteristic"), { name: "NotFoundError" });
              },
            };
          }
          if (uuid === 0x180a) {
            return {
              async getCharacteristic(charUuid) {
                const text = infoChars.get(charUuid);
                if (!text) throw Object.assign(new Error("nope"), { name: "NotFoundError" });
                return { async readValue() { return value(new TextEncoder().encode(text)); } };
              },
            };
          }
          const err = new Error("No service");
          err.name = "NotFoundError";
          throw err;
        },
      },
    },
    addEventListener(type, cb) {
      if (type === "gattserverdisconnected") disconnectListener = cb;
      listeners[type] = cb;
    },
    disconnectListener: () => disconnectListener,
  };
  return device;
}

test("connectWebBluetooth requests InfiniTime devices and initializes the client", async () => {
  const { bluetooth, calls } = fakeBluetooth();
  const logs = [];
  const { client, sensors } = await connectWebBluetooth({ bluetooth, onLog: (m) => logs.push(m) });
  assert.deepEqual(calls.requestDevice.filters, [{ namePrefix: "InfiniTime" }]);
  assert.deepEqual(calls.requestDevice.optionalServices, [
    0xfebb,
    0x180a,
    MOTION_SERVICE_UUID,
    HEART_RATE_SERVICE_UUID,
    BATTERY_SERVICE_UUID,
  ]);
  assert.equal(client.version, 4);
  assert.equal(client.deviceInfo.model, "PineTime");
  assert.equal(client.deviceInfo.firmware, "1.16.1");
  assert.equal(client.connected, true);
  // fake device has no sensor services: monitor still exists, all sensors unavailable
  assert.ok(sensors);
  assert.deepEqual(sensors.availability, { motion: false, steps: false, battery: false, heartRate: false });
});

test("connectWebBluetooth retries a transient GATT connection failure", async () => {
  const device = makeFakeDevice();
  let calls = 0;
  const realConnect = device.gatt.connect.bind(device.gatt);
  device.gatt.connect = async () => {
    calls++;
    if (calls < 3) {
      const err = new Error("Connection Error: Connection attempt failed.");
      err.name = "NetworkError";
      throw err;
    }
    return realConnect();
  };
  const { bluetooth } = fakeBluetooth({ device });
  const logs = [];
  const { client } = await connectWebBluetooth({ bluetooth, onLog: (m) => logs.push(m), connectRetryDelayMs: 1 });
  assert.equal(calls, 3);
  assert.equal(client.connected, true);
  assert.equal(logs.filter((l) => /retrying/.test(l)).length, 2);
});

test("connectWebBluetooth explains persistent connection failures", async () => {
  const device = makeFakeDevice();
  device.gatt.connect = async () => {
    const err = new Error("Connection Error: Connection attempt failed.");
    err.name = "NetworkError";
    throw err;
  };
  const { bluetooth } = fakeBluetooth({ device });
  await assert.rejects(
    () => connectWebBluetooth({ bluetooth, connectRetryDelayMs: 1 }),
    (e) => {
      assert.ok(e instanceof BleFsError);
      assert.match(e.message, /could not connect to the watch/);
      assert.match(e.message, /close other tabs or apps/);
      return true;
    },
  );
});

test("connectWebBluetooth reports a cancelled chooser without crashing", async () => {
  const { bluetooth } = fakeBluetooth({ cancelDevice: true });
  await assert.rejects(() => connectWebBluetooth({ bluetooth }), (e) => {
    assert.ok(e instanceof BleFsError);
    assert.equal(e.message, "No device selected");
    return true;
  });
});

test("connectWebBluetooth maps a missing BLE FS service to the watch-setting hint", async () => {
  const device = makeFakeDevice();
  device.gatt.server.getPrimaryService = async () => {
    const err = new Error("No service");
    err.name = "NotFoundError";
    throw err;
  };
  const { bluetooth } = fakeBluetooth({ device });
  await assert.rejects(() => connectWebBluetooth({ bluetooth }), /Settings > Firmware & files/);
});
