// InfiniTime sensor value parsers, capture buffer, live ring buffer, and CSV export.
// Pure module (no DOM/BLE), unit-tested with node --test.

export const MOTION_SCALE = 1024; // raw motion units per g ("binary milli-g")

export function toG(raw) {
  return raw / MOTION_SCALE;
}

/** Parse 3 little-endian int16 motion values (X, Y, Z). Returns null if malformed. */
export function parseMotionValues(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 6) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const x = view.getInt16(0, true);
  const y = view.getInt16(2, true);
  const z = view.getInt16(4, true);
  return { x, y, z, xG: toG(x), yG: toG(y), zG: toG(z) };
}

/** Parse an unsigned 32-bit little-endian step count. Returns null if malformed. */
export function parseStepCount(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 4) return null;
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
}

/** Parse an unsigned 8-bit battery percentage. Returns null if malformed. */
export function parseBatteryLevel(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 1) return null;
  return bytes[0];
}

/** Parse a BLE heart-rate measurement (0x2A37): flags bit 0 selects u16 LE vs u8 BPM. */
export function parseHeartRate(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 2) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = view.getUint8(0);
  if (flags & 0x01) {
    if (bytes.length < 3) return null;
    return view.getUint16(1, true);
  }
  return view.getUint8(1);
}

/** Timestamped motion capture buffer; timestamps are milliseconds since capture start. */
export class CaptureBuffer {
  constructor({ maxSamples = 200000 } = {}) {
    this.maxSamples = maxSamples;
    this.samples = [];
    this.startedAt = null;
    this.stoppedAt = null;
    this.full = false;
  }

  get recording() {
    return this.startedAt !== null && this.stoppedAt === null;
  }

  get count() {
    return this.samples.length;
  }

  start(now) {
    this.samples = [];
    this.startedAt = now;
    this.stoppedAt = null;
    this.full = false;
  }

  stop(now) {
    if (!this.recording) return;
    this.stoppedAt = now;
  }

  /** Record one motion sample; ignored unless recording. Returns true when stored. */
  add(values, now) {
    if (!this.recording || this.full) return false;
    if (this.samples.length >= this.maxSamples) {
      this.full = true;
      return false;
    }
    this.samples.push({ t: now - this.startedAt, x: values.x, y: values.y, z: values.z });
    return true;
  }

  durationMs(now) {
    if (this.startedAt === null) return 0;
    return (this.stoppedAt ?? now) - this.startedAt;
  }
}

/** Fixed-capacity ring buffer keeping the newest items. */
export class RingBuffer {
  constructor(capacity) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError("RingBuffer capacity must be a positive integer");
    }
    this.capacity = capacity;
    this.items = [];
  }

  get length() {
    return this.items.length;
  }

  push(item) {
    this.items.push(item);
    if (this.items.length > this.capacity) this.items.splice(0, this.items.length - this.capacity);
  }

  clear() {
    this.items = [];
  }

  toArray() {
    return this.items.slice();
  }
}

/** CSV with header `t_ms,x_raw,y_raw,z_raw`; one row per captured sample. */
export function samplesToCsv(samples) {
  const lines = ["t_ms,x_raw,y_raw,z_raw"];
  for (const s of samples) lines.push(`${s.t},${s.x},${s.y},${s.z}`);
  return lines.join("\n") + "\n";
}
