import test from "node:test";
import assert from "node:assert/strict";
import {
  MOTION_SCALE,
  toG,
  parseMotionValues,
  parseStepCount,
  parseBatteryLevel,
  parseHeartRate,
  CaptureBuffer,
  RingBuffer,
  samplesToCsv,
} from "../src/sensors.js";

const u8 = (...bytes) => Uint8Array.from(bytes);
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

test("toG converts binary milli-g to g", () => {
  assert.equal(MOTION_SCALE, 1024);
  assert.equal(toG(1024), 1);
  assert.equal(toG(-512), -0.5);
});

test("parseMotionValues parses three little-endian int16 values", () => {
  const v = parseMotionValues(i16le(1024, -2048, 512));
  assert.deepEqual(v, { x: 1024, y: -2048, z: 512, xG: 1, yG: -2, zG: 0.5 });
});

test("parseMotionValues returns null on short input", () => {
  assert.equal(parseMotionValues(u8(1, 2, 3, 4, 5)), null);
  assert.equal(parseMotionValues(new Uint8Array(0)), null);
});

test("parseStepCount parses a little-endian u32", () => {
  assert.equal(parseStepCount(u32le(123456)), 123456);
  assert.equal(parseStepCount(u32le(0)), 0);
  assert.equal(parseStepCount(u8(1, 2, 3)), null);
});

test("parseBatteryLevel parses a u8 percentage", () => {
  assert.equal(parseBatteryLevel(u8(87)), 87);
  assert.equal(parseBatteryLevel(u8(0)), 0);
  assert.equal(parseBatteryLevel(new Uint8Array(0)), null);
});

test("parseHeartRate handles 8-bit and 16-bit formats and malformed input", () => {
  assert.equal(parseHeartRate(u8(0x00, 72)), 72);
  const wide = u8(0x01, 0x90, 0x01); // 0x0190 = 400
  assert.equal(parseHeartRate(wide), 400);
  assert.equal(parseHeartRate(u8(0x00)), null);
  assert.equal(parseHeartRate(u8(0x01, 0x90)), null);
  assert.equal(parseHeartRate(new Uint8Array(0)), null);
});

test("CaptureBuffer records only while capturing with relative timestamps", () => {
  const cap = new CaptureBuffer();
  assert.equal(cap.recording, false);
  assert.equal(cap.add({ x: 1, y: 2, z: 3 }, 1000), false);
  cap.start(1000);
  assert.equal(cap.recording, true);
  assert.equal(cap.add({ x: 1, y: 2, z: 3 }, 1050), true);
  assert.equal(cap.add({ x: 4, y: 5, z: 6 }, 1200), true);
  assert.deepEqual(cap.samples, [
    { t: 50, x: 1, y: 2, z: 3 },
    { t: 200, x: 4, y: 5, z: 6 },
  ]);
  cap.stop(1300);
  assert.equal(cap.recording, false);
  assert.equal(cap.add({ x: 7, y: 8, z: 9 }, 1400), false);
  assert.equal(cap.durationMs(9999), 300);
});

test("CaptureBuffer start resets previous samples and caps at maxSamples", () => {
  const cap = new CaptureBuffer({ maxSamples: 2 });
  cap.start(0);
  for (let i = 0; i < 5; i++) cap.add({ x: i, y: 0, z: 0 }, i);
  assert.equal(cap.count, 2);
  assert.equal(cap.full, true);
  assert.equal(cap.add({ x: 99, y: 0, z: 0 }, 10), false);
  cap.start(100);
  assert.equal(cap.count, 0);
  assert.equal(cap.full, false);
});

test("CaptureBuffer reset clears state", () => {
  const cap = new CaptureBuffer();
  cap.start(0);
  cap.add({ x: 1, y: 1, z: 1 }, 5);
  cap.stop(10);
  cap.samples = [];
  cap.startedAt = null;
  cap.stoppedAt = null;
  assert.equal(cap.count, 0);
  assert.equal(cap.recording, false);
  assert.equal(cap.durationMs(100), 0);
});

test("RingBuffer keeps the newest items up to capacity", () => {
  const ring = new RingBuffer(3);
  for (let i = 1; i <= 5; i++) ring.push(i);
  assert.equal(ring.length, 3);
  assert.deepEqual(ring.toArray(), [3, 4, 5]);
  ring.clear();
  assert.deepEqual(ring.toArray(), []);
  assert.throws(() => new RingBuffer(0), RangeError);
});

test("samplesToCsv emits exact header and rows", () => {
  const csv = samplesToCsv([
    { t: 0, x: 1024, y: -2048, z: 512 },
    { t: 50, x: 0, y: 0, z: 1024 },
  ]);
  assert.equal(csv, "t_ms,x_raw,y_raw,z_raw\n0,1024,-2048,512\n50,0,0,1024\n");
});

test("samplesToCsv with no samples is header only", () => {
  assert.equal(samplesToCsv([]), "t_ms,x_raw,y_raw,z_raw\n");
});
