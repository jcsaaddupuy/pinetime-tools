import test from "node:test";
import assert from "node:assert/strict";
import {
  SensorMonitor,
  createWebBluetoothSensorTransport,
  MOTION_SERVICE_UUID,
  MOTION_VALUES_CHAR_UUID,
  STEP_COUNT_CHAR_UUID,
  HEART_RATE_SERVICE_UUID,
  HEART_RATE_MEASUREMENT_CHAR_UUID,
  BATTERY_SERVICE_UUID,
  BATTERY_LEVEL_CHAR_UUID,
} from "../src/sensors-ble.js";

const i16le = (...values) => {
  const out = new Uint8Array(values.length * 2);
  const view = new DataView(out.buffer);
  values.forEach((v, i) => view.setInt16(i * 2, v, true));
  return out;
};
const u32le = (value) => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, true);
  return out;
};

function fakeTransport(overrides = {}) {
  const calls = { subs: [], stopped: 0 };
  const transport = {
    async subscribeMotion(cb) {
      calls.subs.push({
        key: "motion",
        fire: (bytes) => cb(bytes),
      });
    },
    async subscribeSteps(cb) {
      calls.subs.push({ key: "steps", fire: (bytes) => cb(bytes) });
    },
    async subscribeHeartRate(cb) {
      calls.subs.push({ key: "heartRate", fire: (bytes) => cb(bytes) });
    },
    async subscribeBattery(cb) {
      calls.subs.push({ key: "battery", fire: (bytes) => cb(bytes) });
    },
    stop() {
      calls.stopped++;
    },
    ...overrides,
  };
  return { transport, calls };
}

test("SensorMonitor.start subscribes to all streams and reports availability", async () => {
  const { transport, calls } = fakeTransport();
  const got = { motion: [], steps: [], heartRate: [], battery: [], availability: [] };
  const monitor = new SensorMonitor({
    transport,
    onMotion: (v) => got.motion.push(v),
    onSteps: (v) => got.steps.push(v),
    onHeartRate: (v) => got.heartRate.push(v),
    onBattery: (v) => got.battery.push(v),
    onAvailability: (a) => got.availability.push(a),
  });
  await monitor.start();
  assert.deepEqual(monitor.availability, { motion: true, steps: true, battery: true, heartRate: true });
  const byKey = Object.fromEntries(calls.subs.map((s) => [s.key, s]));
  byKey.motion.fire(i16le(1024, 0, 0));
  byKey.steps.fire(u32le(42));
  byKey.heartRate.fire(Uint8Array.from([0x00, 70]));
  byKey.battery.fire(Uint8Array.from([80]));
  assert.deepEqual(got.motion.at(-1), { x: 1024, y: 0, z: 0, xG: 1, yG: 0, zG: 0 });
  assert.equal(got.steps.at(-1), 42);
  assert.equal(got.heartRate.at(-1), 70);
  assert.equal(got.battery.at(-1), 80);
  assert.deepEqual(got.availability.at(-1), { motion: true, steps: true, battery: true, heartRate: true });
});

test("SensorMonitor.start marks missing sensors unavailable and keeps going", async () => {
  const { transport } = fakeTransport({
    async subscribeHeartRate() {
      const err = new Error("No service");
      err.name = "NotFoundError";
      throw err;
    },
  });
  const logs = [];
  const monitor = new SensorMonitor({ transport, onLog: (m) => logs.push(m) });
  await monitor.start();
  assert.deepEqual(monitor.availability, { motion: true, steps: true, battery: true, heartRate: false });
  assert.ok(logs.some((l) => /Heart rate sensor unavailable/.test(l)));
});

test("SensorMonitor.refresh reads steps, motion and battery once", async () => {
  const { transport } = fakeTransport({
    async readMotion() {
      return i16le(512, 512, 512);
    },
    async readSteps() {
      return u32le(7);
    },
    async readBattery() {
      return Uint8Array.from([55]);
    },
  });
  const got = { motion: [], steps: [], battery: [] };
  const monitor = new SensorMonitor({
    transport,
    onMotion: (v) => got.motion.push(v),
    onSteps: (v) => got.steps.push(v),
    onBattery: (v) => got.battery.push(v),
  });
  await monitor.refresh();
  assert.equal(got.steps.at(-1), 7);
  assert.equal(got.battery.at(-1), 55);
  assert.equal(got.motion.at(-1).xG, 0.5);
  assert.deepEqual(monitor.availability, { motion: true, steps: true, battery: true, heartRate: false });
});

test("SensorMonitor.stop calls transport stop and unmarks started", async () => {
  const { transport, calls } = fakeTransport();
  const monitor = new SensorMonitor({ transport });
  await monitor.start();
  assert.equal(monitor.started, true);
  await monitor.stop();
  assert.equal(monitor.started, false);
  assert.equal(calls.stopped, 1);
});

function makeChar(bytes) {
  const listeners = [];
  const char = {
    value: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    async readValue() {
      return char.value;
    },
    async startNotifications() {
      return char;
    },
    async stopNotifications() {
      return char;
    },
    addEventListener(type, cb) {
      if (type === "characteristicvaluechanged") listeners.push(cb);
    },
    removeEventListener() {},
    notify() {
      for (const cb of listeners) cb({ target: char });
    },
  };
  return char;
}

function makeServer() {
  const chars = {
    [MOTION_SERVICE_UUID]: {
      [MOTION_VALUES_CHAR_UUID]: makeChar(i16le(1024, 0, 0)),
      [STEP_COUNT_CHAR_UUID]: makeChar(u32le(9)),
    },
    [HEART_RATE_SERVICE_UUID]: { [HEART_RATE_MEASUREMENT_CHAR_UUID]: makeChar(Uint8Array.from([0x00, 60])) },
    [BATTERY_SERVICE_UUID]: { [BATTERY_LEVEL_CHAR_UUID]: makeChar(Uint8Array.from([90])) },
  };
  return {
    chars,
    async getPrimaryService(uuid) {
      const byChar = chars[uuid];
      if (!byChar) throw Object.assign(new Error("No service"), { name: "NotFoundError" });
      return {
        async getCharacteristic(charUuid) {
          const char = byChar[charUuid];
          if (!char) throw Object.assign(new Error("No characteristic"), { name: "NotFoundError" });
          return char;
        },
      };
    },
  };
}

test("createWebBluetoothSensorTransport subscribes and forwards raw bytes", async () => {
  const server = makeServer();
  const chars = server.chars;
  const transport = createWebBluetoothSensorTransport(server);
  const got = { motion: null, steps: null, heartRate: null, battery: null };
  await transport.subscribeMotion((b) => (got.motion = b));
  await transport.subscribeSteps((b) => (got.steps = b));
  await transport.subscribeHeartRate((b) => (got.heartRate = b));
  await transport.subscribeBattery((b) => (got.battery = b));
  chars[MOTION_SERVICE_UUID][MOTION_VALUES_CHAR_UUID].notify();
  chars[MOTION_SERVICE_UUID][STEP_COUNT_CHAR_UUID].notify();
  chars[HEART_RATE_SERVICE_UUID][HEART_RATE_MEASUREMENT_CHAR_UUID].notify();
  chars[BATTERY_SERVICE_UUID][BATTERY_LEVEL_CHAR_UUID].notify();
  assert.deepEqual([...got.motion], [...i16le(1024, 0, 0)]);
  assert.deepEqual([...got.steps], [...u32le(9)]);
  assert.equal(got.heartRate.length, 2);
  assert.equal(got.battery[0], 90);
});

test("createWebBluetoothSensorTransport reads values", async () => {
  const transport = createWebBluetoothSensorTransport(makeServer());
  assert.deepEqual([...(await transport.readMotion())], [...i16le(1024, 0, 0)]);
  assert.equal(new DataView((await transport.readSteps()).buffer).getUint32(0, true), 9);
  assert.equal((await transport.readBattery())[0], 90);
});

test("createWebBluetoothSensorTransport rejects for a missing service", async () => {
  const transport = createWebBluetoothSensorTransport({
    async getPrimaryService() {
      throw Object.assign(new Error("No service"), { name: "NotFoundError" });
    },
  });
  await assert.rejects(() => transport.subscribeMotion(() => {}), /No service/);
});
