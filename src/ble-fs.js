// BLE FS client for InfiniTime over Web Bluetooth, plus a transport abstraction
// so protocol behavior can be tested without hardware.

import {
  Cmd,
  Status,
  FsStatusError,
  FS_SERVICE_UUID,
  FS_VERSION_CHAR_UUID,
  FS_TRANSFER_CHAR_UUID,
  DEVICE_INFO_SERVICE_UUID,
  MODEL_CHAR_UUID,
  FIRMWARE_CHAR_UUID,
  encodePath,
  encodeWriteHeader,
  encodeWriteData,
  encodeMkdir,
  encodeDelete,
  encodeReadHeader,
  encodeReadPacing,
  parseReadResponse,
  parseWriteResponse,
  parseStatusResponse,
  parentDir,
  isWriteResponseSuccess,
} from "./protocol.js";
import {
  SensorMonitor,
  createWebBluetoothSensorTransport,
  MOTION_SERVICE_UUID,
  HEART_RATE_SERVICE_UUID,
  BATTERY_SERVICE_UUID,
} from "./sensors-ble.js";

export const WATCH_SETTING_HINT =
  'On the watch: Settings > Firmware & files > Enabled (or Till reboot).';

export class BleFsError extends Error {
  constructor(message, { cause, hint } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "BleFsError";
    this.hint = hint;
  }
}

class GATTWriteError extends Error {
  constructor(cause) {
    super(`GATT write failed: ${cause?.message ?? cause}`, { cause });
    this.name = "GATTWriteError";
  }
}

class DisconnectError extends Error {
  constructor() {
    super("Watch disconnected");
    this.name = "DisconnectError";
  }
}

class ShortNotificationError extends Error {
  constructor(length, expected, command) {
    super(
      `Short notification: received ${length} bytes, expected at least ${expected} for command 0x${command.toString(16)}. ` +
        "Your browser may not support sufficiently large BLE messages.",
    );
    this.name = "ShortNotificationError";
    this.length = length;
    this.expected = expected;
  }
}

/** Map low-level Web Bluetooth / GATT errors to actionable messages. */
export function explainBleError(err, context = "BLE FS operation") {
  if (err instanceof BleFsError) return err;
  const name = err?.name ?? "";
  const message = err?.message ?? String(err);
  if (name === "NotFoundError") {
    return new BleFsError(
      `${context}: BLE FS service is unavailable on this device. ${WATCH_SETTING_HINT}`,
      { cause: err, hint: WATCH_SETTING_HINT },
    );
  }
  if (name === "NetworkError" && /connection/i.test(message) && !/GATT/i.test(message)) {
    return new BleFsError(
      `${context}: could not connect to the watch (${message}). Make sure the watch is awake and nearby, close other tabs or apps connected to it, and toggle the watch's Bluetooth or reboot the watch. If macOS shows a Bluetooth pairing request, enter the 6-digit code shown on the watch screen; if the watch shows no code, forget InfiniTime in macOS System Settings > Bluetooth, reboot the watch, and click Connect again.`,
      { cause: err },
    );
  }
  if (
    name === "SecurityError" ||
    name === "NotAuthorizedError" ||
    /insufficient|authoriz|not permitted|not allowed/i.test(message)
  ) {
    return new BleFsError(`${context}: file access denied by the watch. ${WATCH_SETTING_HINT}`, {
      cause: err,
      hint: WATCH_SETTING_HINT,
    });
  }
  if (name === "GATTWriteError") {
    return new BleFsError(`${context}: write rejected (${message}). ${WATCH_SETTING_HINT}`, {
      cause: err,
      hint: WATCH_SETTING_HINT,
    });
  }
  return err instanceof Error ? err : new BleFsError(String(err));
}

export class BleFsClient {
  #transport;
  #timeoutMs;
  #initialChunkSize;
  #minChunkSize;
  #onLog;
  #onDisconnect;
  #pending = null;
  #connected = false;
  #version = null;
  #deviceInfo = {};
  #warnedNonStandardStatus = false;

  constructor({
    transport,
    timeoutMs = 5000,
    initialChunkSize = 160,
    minChunkSize = 8,
    onLog = () => {},
    onDisconnect = () => {},
  }) {
    // Keep 12 + initialChunkSize <= 172 so each 0x22 packet fits one ATT write at
    // the ATT MTU 185 macOS Chrome negotiates with InfiniTime. Larger packets make
    // Chrome use write-long, which InfiniTime 1.16.1 corrupts past the first fragment.
    if (!Number.isInteger(initialChunkSize) || initialChunkSize < 8 || initialChunkSize > 170) {
      throw new RangeError("initialChunkSize must be an integer between 8 and 170");
    }
    if (!Number.isInteger(minChunkSize) || minChunkSize < 1 || minChunkSize > initialChunkSize) {
      throw new RangeError("minChunkSize must be between 1 and initialChunkSize");
    }
    this.#transport = transport;
    this.#timeoutMs = timeoutMs;
    this.#initialChunkSize = initialChunkSize;
    this.#minChunkSize = minChunkSize;
    this.#onLog = onLog;
    this.#onDisconnect = onDisconnect;
  }

  get connected() {
    return this.#connected;
  }

  get version() {
    return this.#version;
  }

  get deviceInfo() {
    return this.#deviceInfo;
  }

  get minChunkSize() {
    return this.#minChunkSize;
  }

  /** Subscribe to notifications, hook disconnect, and read the FS protocol version. */
  async init() {
    try {
      await this.#transport.subscribe((bytes) => this.#handleNotification(bytes));
    } catch (err) {
      throw explainBleError(err, "enable BLE notifications");
    }
    this.#transport.onDisconnect?.(() => this.#handleDisconnect());

    let versionBytes;
    try {
      versionBytes = await this.#transport.readVersion();
    } catch (err) {
      throw explainBleError(err, "read FS version");
    }
    if (!versionBytes || versionBytes.length < 2) {
      throw new BleFsError("Invalid FS version characteristic response");
    }
    const view = new DataView(versionBytes.buffer, versionBytes.byteOffset, versionBytes.byteLength);
    this.#version = view.getUint16(0, true);

    if (typeof this.#transport.readDeviceInfo === "function") {
      try {
        this.#deviceInfo = (await this.#transport.readDeviceInfo()) ?? {};
      } catch (err) {
        this.#onLog(`Device info unavailable: ${err?.message ?? err}`);
      }
    }
    this.#connected = true;
    this.#onLog(`Connected: FS protocol version ${this.#version}`);
    return { version: this.#version, deviceInfo: this.#deviceInfo };
  }

  disconnect() {
    this.#transport.disconnect?.();
    this.#handleDisconnect();
  }

  #handleDisconnect() {
    if (this.#connected === false && this.#pending === null) return;
    this.#connected = false;
    const pending = this.#pending;
    this.#pending = null;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(new DisconnectError());
    }
    this.#onLog("Disconnected from watch");
    this.#onDisconnect();
  }

  #handleNotification(bytes) {
    const pending = this.#pending;
    if (!pending) {
      this.#onLog(`Unsolicited notification ignored (${bytes.length} bytes)`);
      return;
    }
    const command = bytes[0];
    if (command !== pending.expectedCommand) {
      this.#onLog(
        `Unexpected response command 0x${command.toString(16)} while waiting for 0x${pending.expectedCommand.toString(16)} (${pending.context}); ignoring`,
      );
      return;
    }
    const minLength = pending.expectedCommand === Cmd.WRITE_RESPONSE ? 20 : 2;
    if (bytes.length < minLength) {
      pending.notificationError = new ShortNotificationError(bytes.length, minLength, command);
      this.#settleIfReady(pending);
      return;
    }
    if (pending.notification) {
      this.#onLog(`Duplicate response 0x${command.toString(16)} ignored (${pending.context})`);
      return;
    }
    pending.notification = bytes;
    this.#settleIfReady(pending);
  }

  // A command is only complete once the GATT write promise has settled AND the
  // watch notification arrived; the notification may arrive first (Chrome).
  #settleIfReady(pending) {
    if (this.#pending !== pending) return;
    if (pending.notificationError) {
      this.#finishPending(pending, pending.notificationError);
      return;
    }
    if (pending.writeSettled && !pending.writeOk) {
      this.#finishPending(pending, pending.writeError);
      return;
    }
    if (pending.writeSettled && pending.writeOk && pending.notification) {
      this.#finishPending(pending, null, pending.notification);
    }
  }

  #finishPending(pending, error, value) {
    if (this.#pending !== pending) return;
    this.#pending = null;
    clearTimeout(pending.timer);
    if (error) pending.reject(error);
    else pending.resolve(value);
  }

  #send(packet, expectedCommand, context) {
    if (!this.#connected) {
      return Promise.reject(new BleFsError(`Not connected to the watch (${context})`));
    }
    if (this.#pending) {
      return Promise.reject(new Error("Internal error: concurrent BLE FS command"));
    }
    return new Promise((resolve, reject) => {
      const entry = {
        expectedCommand,
        context,
        resolve,
        reject,
        timer: null,
        writeSettled: false,
        writeOk: false,
        writeError: null,
        notification: null,
        notificationError: null,
      };
      entry.timer = setTimeout(() => {
        this.#finishPending(
          entry,
          new BleFsError(
            `Timed out after ${this.#timeoutMs} ms waiting for 0x${expectedCommand.toString(16)} (${context})`,
          ),
        );
      }, this.#timeoutMs);
      this.#pending = entry;
      Promise.resolve()
        .then(() => this.#transport.write(packet))
        .then(
          () => {
            entry.writeSettled = true;
            entry.writeOk = true;
            this.#settleIfReady(entry);
          },
          (err) => {
            entry.writeSettled = true;
            entry.writeOk = false;
            entry.writeError = this.#connected ? new GATTWriteError(err) : new DisconnectError();
            this.#settleIfReady(entry);
          },
        );
    });
  }

  // Write responses (0x21) on InfiniTime <= 1.16.1 leave the status byte
  // uninitialized on success; only negative LittleFS codes are real errors.
  #checkWriteStatus(status, context) {
    if (isWriteResponseSuccess(status)) {
      if (status !== Status.SUCCESS && !this.#warnedNonStandardStatus) {
        this.#warnedNonStandardStatus = true;
        this.#onLog(
          `Watch returned non-standard success status 0x${(status & 0xff).toString(16).padStart(2, "0")} for ${context}; treating it as success (InfiniTime <= 1.16.1 leaves this byte uninitialized)`,
        );
      }
      return;
    }
    throw new FsStatusError(status, context);
  }

  async #mkdir(path) {
    const bytes = await this.#send(encodeMkdir(path), Cmd.MKDIR_STATUS, `mkdir ${path}`);
    return parseStatusResponse(bytes, Cmd.MKDIR_STATUS);
  }

  /** Create path and all missing parents. Existing directories (-17) are fine. */
  async ensureDir(path) {
    const { path: normalized } = encodePath(path);
    if (normalized === "/") return;
    let current = "";
    for (const segment of normalized.split("/").filter(Boolean)) {
      current += "/" + segment;
      let res;
      try {
        res = await this.#mkdir(current);
      } catch (err) {
        throw explainBleError(err, `mkdir ${current}`);
      }
      if (res.success) continue;
      if (res.status === Status.EXISTS) continue;
      throw new FsStatusError(res.status, `mkdir ${current}`);
    }
  }

  /** Delete a file. Returns { deleted } or { deleted: false, missing: true } when absent (-2). */
  async deleteFile(path) {
    const { path: normalized } = encodePath(path);
    let bytes;
    try {
      bytes = await this.#send(encodeDelete(normalized), Cmd.DELETE_STATUS, `delete ${normalized}`);
    } catch (err) {
      throw explainBleError(err, `delete ${normalized}`);
    }
    const res = parseStatusResponse(bytes, Cmd.DELETE_STATUS);
    if (res.success) return { path: normalized, deleted: true, missing: false };
    if (res.status === Status.NO_ENTRY) return { path: normalized, deleted: false, missing: true };
    throw new FsStatusError(res.status, `delete ${normalized}`);
  }

  /**
   * Read a file with the 0x10/0x12 read protocol; notifications carry 0x11 chunks.
   * Shrinks the requested chunk size if a notification arrives truncated.
   */
  async readFile(path, { onProgress = () => {}, chunkSize = 128 } = {}) {
    const { path: normalized } = encodePath(path);
    if (!Number.isInteger(chunkSize) || chunkSize < 16) {
      throw new RangeError("chunkSize must be an integer >= 16");
    }
    let size = chunkSize;
    let offset = 0;
    let totalLen = null;
    const parts = [];

    const request = async (packet, context) => {
      try {
        return await this.#send(packet, Cmd.READ_DATA, context);
      } catch (err) {
        throw explainBleError(err, context);
      }
    };

    let bytes = await request(encodeReadHeader(normalized, { offset, chunkSize: size }), `read header ${normalized}`);
    while (true) {
      let res;
      try {
        res = parseReadResponse(bytes);
      } catch (err) {
        if (size <= 16) throw new BleFsError(`Read failed for ${normalized}: ${err.message}`, { cause: err });
        size = Math.max(16, Math.floor(size / 2));
        this.#onLog(`Read response too short; reducing read chunk to ${size} bytes`);
        bytes = await request(encodeReadPacing(offset, size), `read ${normalized} @${offset}`);
        continue;
      }
      if (!res.success) {
        if (res.status < 0) throw new FsStatusError(res.status, `read ${normalized}`);
        throw new BleFsError(`Unexpected read status ${res.status} for ${normalized}`);
      }
      if (res.truncated) {
        if (size <= 16) {
          throw new BleFsError(
            `Read notification truncated at the minimum chunk size (${size} bytes); this browser cannot deliver sufficiently large BLE notifications`,
          );
        }
        size = Math.max(16, Math.floor(size / 2));
        this.#onLog(
          `Read notification truncated (${res.data.length}/${res.chunkLen} bytes); reducing read chunk to ${size} bytes`,
        );
        bytes = await request(encodeReadPacing(offset, size), `read ${normalized} @${offset}`);
        continue;
      }
      totalLen = res.totalLen;
      if (res.data.length > 0) {
        parts.push(res.data);
        offset = res.offset + res.data.length;
      }
      onProgress(offset, totalLen);
      if (offset >= totalLen || res.data.length === 0) break;
      bytes = await request(encodeReadPacing(offset, size), `read ${normalized} @${offset}`);
    }

    const out = new Uint8Array(totalLen ?? offset);
    let pos = 0;
    for (const part of parts) {
      const take = Math.min(part.length, out.length - pos);
      out.set(part.subarray(0, take), pos);
      pos += take;
      if (pos >= out.length) break;
    }
    return out;
  }

  /**
   * Write a file: 0x20 header, then paced 0x22 chunks with adaptive chunk sizing.
   * Creates parent directories first.
   */
  async writeFile(path, data, { onProgress = () => {}, ensureParents = true } = {}) {
    const { path: normalized } = encodePath(path);
    const payload = data instanceof Uint8Array ? data : new Uint8Array(data);
    const totalSize = payload.length;

    if (ensureParents) await this.ensureDir(parentDir(normalized));

    let headerBytes;
    try {
      headerBytes = await this.#send(
        encodeWriteHeader(normalized, { totalSize }),
        Cmd.WRITE_RESPONSE,
        `write header ${normalized}`,
      );
    } catch (err) {
      throw explainBleError(err, `write ${normalized}`);
    }
    const headerRes = parseWriteResponse(headerBytes);
    this.#checkWriteStatus(headerRes.status, `write header ${normalized}`);
    if (totalSize > 0 && headerRes.freespace === 0) {
      throw new FsStatusError(Status.NO_SPACE, `write ${normalized}`);
    }

    let sent = 0;
    let chunkSize = this.#initialChunkSize;
    while (sent < totalSize) {
      const length = Math.min(chunkSize, totalSize - sent);
      const packet = encodeWriteData(sent, payload.subarray(sent, sent + length));
      let responseBytes;
      try {
        responseBytes = await this.#send(
          packet,
          Cmd.WRITE_RESPONSE,
          `write data ${normalized} @${sent}`,
        );
      } catch (err) {
        if (err?.name === "GATTWriteError") {
          if (chunkSize > this.#minChunkSize) {
            const next = Math.max(this.#minChunkSize, Math.floor(chunkSize / 2));
            this.#onLog(
              `Chunk write of ${length} data bytes failed (${err.message}); reducing chunk to ${next} data bytes`,
            );
            chunkSize = next;
            continue;
          }
          throw new BleFsError(
            `Write failed at the minimum chunk size (${this.#minChunkSize} data bytes): ${err.message}. ${WATCH_SETTING_HINT}`,
            { cause: err, hint: WATCH_SETTING_HINT },
          );
        }
        throw explainBleError(err, `write ${normalized}`);
      }
      const res = parseWriteResponse(responseBytes);
      this.#checkWriteStatus(res.status, `write data ${normalized} @${sent}`);
      sent += length;
      onProgress(sent, totalSize);
      if (res.freespace === 0 && sent < totalSize) {
        throw new FsStatusError(Status.NO_SPACE, `write ${normalized}`);
      }
    }
    return { path: normalized, bytesWritten: totalSize, chunkSize };
  }
}

const toU8 = (dataView) =>
  new Uint8Array(dataView.buffer.slice(dataView.byteOffset, dataView.byteOffset + dataView.byteLength));

const decodeText = (dataView) => new TextDecoder("utf-8").decode(toU8(dataView)).replace(/\0+$/, "").trim();

/**
 * Connect to a PineTime via Web Bluetooth and return an initialized BleFsClient.
 * Options: { bluetooth, timeoutMs, onLog, onDisconnect }
 */
async function connectGattWithRetry(device, { attempts, delays, onLog }) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await device.gatt.connect();
    } catch (err) {
      lastError = err;
      if (attempt < attempts) {
        const wait = delays[Math.min(attempt - 1, delays.length - 1)] ?? 0;
        onLog(`Connection attempt ${attempt} failed (${err?.message ?? err}); retrying in ${wait} ms…`);
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  }
  throw lastError;
}

export async function connectWebBluetooth({
  bluetooth = globalThis.navigator?.bluetooth,
  onLog = () => {},
  connectAttempts = 5,
  connectRetryDelayMs,
  connectRetryDelaysMs = [400, 800, 1500, 2500],
  requireFs = true,
  onDeviceDisconnect = () => {},
  onMotion = () => {},
  onSteps = () => {},
  onBattery = () => {},
  onHeartRate = () => {},
  onAvailability = () => {},
  ...clientOptions
} = {}) {
  if (!bluetooth) {
    throw new BleFsError("Web Bluetooth is not available in this browser. Use desktop Chrome or Edge.");
  }
  let device;
  try {
    device = await bluetooth.requestDevice({
      filters: [{ namePrefix: "InfiniTime" }],
      optionalServices: requireFs
        ? [
            FS_SERVICE_UUID,
            DEVICE_INFO_SERVICE_UUID,
            MOTION_SERVICE_UUID,
            HEART_RATE_SERVICE_UUID,
            BATTERY_SERVICE_UUID,
          ]
        : [DEVICE_INFO_SERVICE_UUID, MOTION_SERVICE_UUID, HEART_RATE_SERVICE_UUID, BATTERY_SERVICE_UUID],
    });
  } catch (err) {
    if (err?.name === "NotFoundError") {
      throw new BleFsError("No device selected", { cause: err });
    }
    throw err;
  }

  let server;
  try {
    const delays =
      connectRetryDelayMs != null
        ? Array(Math.max(1, connectAttempts - 1)).fill(connectRetryDelayMs)
        : connectRetryDelaysMs;
    server = await connectGattWithRetry(device, {
      attempts: connectAttempts,
      delays,
      onLog,
    });
  } catch (err) {
    try {
      device.gatt.disconnect();
    } catch {
      // ignore
    }
    throw explainBleError(err, "connect to the watch");
  }

  const disconnectListeners = [];
  let client = null;

  if (requireFs) {
    let versionChar;
    let transferChar;
    try {
      const service = await server.getPrimaryService(FS_SERVICE_UUID);
      versionChar = await service.getCharacteristic(FS_VERSION_CHAR_UUID);
      transferChar = await service.getCharacteristic(FS_TRANSFER_CHAR_UUID);
    } catch (err) {
      try {
        device.gatt.disconnect();
      } catch {
        // ignore
      }
      throw explainBleError(err, "connect to the watch");
    }

    const transport = {
      async write(bytes) {
        await transferChar.writeValueWithResponse(bytes);
      },
      async subscribe(callback) {
        const handler = (event) => {
          const value = event.target.value;
          callback(toU8(value));
        };
        transferChar.addEventListener("characteristicvaluechanged", handler);
        await transferChar.startNotifications();
      },
      async readVersion() {
        return toU8(await versionChar.readValue());
      },
      async readDeviceInfo() {
        const info = { name: device.name ?? "InfiniTime" };
        try {
          const infoService = await server.getPrimaryService(DEVICE_INFO_SERVICE_UUID);
          info.model = decodeText(await (await infoService.getCharacteristic(MODEL_CHAR_UUID)).readValue());
          info.firmware = decodeText(
            await (await infoService.getCharacteristic(FIRMWARE_CHAR_UUID)).readValue(),
          );
        } catch (err) {
          onLog(`Device info service unavailable: ${err?.message ?? err}`);
        }
        return info;
      },
      onDisconnect(cb) {
        disconnectListeners.push(cb);
      },
      disconnect() {
        try {
          device.gatt.disconnect();
        } catch {
          // ignore
        }
      },
    };

    client = new BleFsClient({ transport, onLog, ...clientOptions });
    await client.init();
  }

  device.addEventListener("gattserverdisconnected", () => {
    for (const cb of disconnectListeners) cb();
    onDeviceDisconnect();
  });

  let sensors = null;
  try {
    const sensorTransport = createWebBluetoothSensorTransport(server, { onLog });
    sensors = new SensorMonitor({
      transport: sensorTransport,
      onLog,
      onMotion,
      onSteps,
      onBattery,
      onHeartRate,
      onAvailability,
    });
    await sensors.start();
  } catch (err) {
    onLog(`Sensors unavailable: ${err?.message ?? err}`);
    sensors = null;
  }

  return { client, sensors };
}
