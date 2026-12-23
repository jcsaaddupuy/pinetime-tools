// BLE sensor monitor for InfiniTime: motion XYZ, step count, battery, heart rate.
// SensorMonitor works over a small transport interface so it can be unit-tested
// with a fake; createWebBluetoothSensorTransport implements it via GATT.

import {
  parseBatteryLevel,
  parseHeartRate,
  parseMotionValues,
  parseStepCount,
} from "./sensors.js";

export const MOTION_SERVICE_UUID = "00030000-78fc-48fe-8e23-433b3a1942d0";
export const STEP_COUNT_CHAR_UUID = "00030001-78fc-48fe-8e23-433b3a1942d0";
export const MOTION_VALUES_CHAR_UUID = "00030002-78fc-48fe-8e23-433b3a1942d0";
export const HEART_RATE_SERVICE_UUID = 0x180d;
export const HEART_RATE_MEASUREMENT_CHAR_UUID = 0x2a37;
export const BATTERY_SERVICE_UUID = 0x180f;
export const BATTERY_LEVEL_CHAR_UUID = 0x2a19;

export const SENSOR_KEYS = Object.freeze(["motion", "steps", "heartRate", "battery"]);

function toU8(value) {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  return new Uint8Array(value);
}

/**
 * Sensor monitor over a transport:
 * transport = {
 *   subscribeMotion(cb), subscribeSteps(cb), subscribeHeartRate(cb), subscribeBattery(cb),
 *   readMotion(), readSteps(), readBattery(), stop()
 * }
 * Each subscribe/read resolves with raw bytes; rejections mean that sensor is unavailable.
 */
export class SensorMonitor {
  #transport;
  #onLog;
  #onMotion;
  #onSteps;
  #onBattery;
  #onHeartRate;
  #onAvailability;
  #availability = { motion: false, steps: false, battery: false, heartRate: false };
  #notified = { motion: false, steps: false, battery: false, heartRate: false };
  #started = false;

  constructor({
    transport,
    onMotion = () => {},
    onSteps = () => {},
    onBattery = () => {},
    onHeartRate = () => {},
    onAvailability = () => {},
    onLog = () => {},
  }) {
    this.#transport = transport;
    this.#onMotion = onMotion;
    this.#onSteps = onSteps;
    this.#onBattery = onBattery;
    this.#onHeartRate = onHeartRate;
    this.#onAvailability = onAvailability;
    this.#onLog = onLog;
  }

  get started() {
    return this.#started;
  }

  get availability() {
    return { ...this.#availability };
  }

  #markStreamActive(key, label) {
    if (this.#notified[key]) return;
    this.#notified[key] = true;
    this.#onLog(`${label} stream active: first notification received`);
  }

  #setAvailable(key) {
    if (this.#availability[key]) return;
    this.#availability[key] = true;
    this.#onAvailability(this.availability);
  }

  async #startStream(key, label, subscribe, read, handle) {
    try {
      await subscribe((bytes) => {
        this.#markStreamActive(key, label);
        this.#setAvailable(key);
        handle(bytes);
      });
      this.#setAvailable(key);
      return true;
    } catch (err) {
      this.#onLog(`${label} sensor unavailable: ${err?.message ?? err}`);
      // Fall back to a one-shot read for sensors that support it.
      if (read) {
        try {
          const value = read();
          if (value != null && value !== undefined) {
            this.#setAvailable(key);
            handle(value);
            return true;
          }
        } catch (readErr) {
          this.#onLog(`${label} read unavailable: ${readErr?.message ?? readErr}`);
        }
      }
      return false;
    }
  }

  /** Start every sensor stream; unavailable sensors are logged and left false. */
  async start() {
    if (this.#started) return;
    this.#started = true;
    await this.#startStream(
      "motion",
      "Motion",
      (cb) =>
        this.#transport.subscribeMotion?.((bytes) => {
          const parsed = parseMotionValues(bytes);
          if (parsed) cb(parsed);
        }),
      null,
      (values) => this.#onMotion(values),
    );
    await this.#startStream(
      "steps",
      "Steps",
      (cb) =>
        this.#transport.subscribeSteps?.((bytes) => {
          const parsed = parseStepCount(bytes);
          if (parsed !== null) cb(parsed);
        }),
      null,
      (value) => this.#onSteps(value),
    );
    await this.#startStream(
      "heartRate",
      "Heart rate",
      (cb) =>
        this.#transport.subscribeHeartRate?.((bytes) => {
          const parsed = parseHeartRate(bytes);
          if (parsed !== null) cb(parsed);
        }),
      null,
      (value) => this.#onHeartRate(value),
    );
    await this.#startStream(
      "battery",
      "Battery",
      (cb) =>
        this.#transport.subscribeBattery?.((bytes) => {
          const parsed = parseBatteryLevel(bytes);
          if (parsed !== null) cb(parsed);
        }),
      null,
      (value) => this.#onBattery(value),
    );
    this.#onAvailability(this.availability);
  }

  /** One-shot read of every readable sensor value (steps, motion, battery). */
  async refresh() {
    const t = this.#transport;
    if (typeof t.readSteps === "function") {
      try {
        const value = parseStepCount(await t.readSteps());
        if (value !== null) {
          this.#setAvailable("steps");
          this.#onSteps(value);
        }
      } catch (err) {
        this.#onLog(`Steps refresh failed: ${err?.message ?? err}`);
      }
    }
    if (typeof t.readMotion === "function") {
      try {
        const value = parseMotionValues(await t.readMotion());
        if (value) {
          this.#setAvailable("motion");
          this.#onMotion(value);
        }
      } catch (err) {
        this.#onLog(`Motion refresh failed: ${err?.message ?? err}`);
      }
    }
    if (typeof t.readBattery === "function") {
      try {
        const value = parseBatteryLevel(await t.readBattery());
        if (value !== null) {
          this.#setAvailable("battery");
          this.#onBattery(value);
        }
      } catch (err) {
        this.#onLog(`Battery refresh failed: ${err?.message ?? err}`);
      }
    }
  }

  async stop() {
    this.#started = false;
    try {
      await this.#transport.stop?.();
    } catch (err) {
      this.#onLog(`Stopping sensors failed: ${err?.message ?? err}`);
    }
  }
}

function makeSubscriber(characteristic, { parse, onLog, label }) {
  return async (callback) => {
    const handler = (event) => {
      const value = event.target.value;
      callback(toU8(value));
    };
    characteristic.addEventListener("characteristicvaluechanged", handler);
    await characteristic.startNotifications();
    onLog?.(`${label} notifications enabled`);
  };
}

/**
 * Build a sensor transport on an already-connected GATT server.
 * Services that are missing simply reject, and the monitor marks them unavailable.
 */
export function createWebBluetoothSensorTransport(server, { onLog = () => {} } = {}) {
  const getChar = async (serviceUuid, charUuid) => {
    const service = await server.getPrimaryService(serviceUuid);
    return service.getCharacteristic(charUuid);
  };

  const readBytes = async (serviceUuid, charUuid) => {
    const characteristic = await getChar(serviceUuid, charUuid);
    const value = await characteristic.readValue();
    return toU8(value);
  };

  return {
    async subscribeMotion(callback) {
      const characteristic = await getChar(MOTION_SERVICE_UUID, MOTION_VALUES_CHAR_UUID);
      const subscribe = makeSubscriber(characteristic, {
        parse: parseMotionValues,
        onLog,
        label: "Motion",
      });
      await subscribe(callback);
    },
    async subscribeSteps(callback) {
      const characteristic = await getChar(MOTION_SERVICE_UUID, STEP_COUNT_CHAR_UUID);
      const subscribe = makeSubscriber(characteristic, {
        parse: parseStepCount,
        onLog,
        label: "Steps",
      });
      await subscribe(callback);
    },
    async subscribeHeartRate(callback) {
      const characteristic = await getChar(HEART_RATE_SERVICE_UUID, HEART_RATE_MEASUREMENT_CHAR_UUID);
      const subscribe = makeSubscriber(characteristic, {
        parse: parseHeartRate,
        onLog,
        label: "Heart rate",
      });
      await subscribe(callback);
    },
    async subscribeBattery(callback) {
      const characteristic = await getChar(BATTERY_SERVICE_UUID, BATTERY_LEVEL_CHAR_UUID);
      const subscribe = makeSubscriber(characteristic, {
        parse: parseBatteryLevel,
        onLog,
        label: "Battery",
      });
      await subscribe(callback);
    },
    async readMotion() {
      return readBytes(MOTION_SERVICE_UUID, MOTION_VALUES_CHAR_UUID);
    },
    async readSteps() {
      return readBytes(MOTION_SERVICE_UUID, STEP_COUNT_CHAR_UUID);
    },
    async readBattery() {
      return readBytes(BATTERY_SERVICE_UUID, BATTERY_LEVEL_CHAR_UUID);
    },
    stop() {},
  };
}
