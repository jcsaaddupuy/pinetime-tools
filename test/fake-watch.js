// Fake InfiniTime BLE FS watch for unit tests (no hardware).

import { Cmd } from "../src/protocol.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function response21(status, offset, freespace = 0) {
  const out = new Uint8Array(20);
  const view = new DataView(out.buffer);
  out[0] = Cmd.WRITE_RESPONSE;
  view.setInt8(1, status);
  view.setUint32(4, offset, true);
  view.setUint32(16, freespace, true);
  return out;
}

export function readResponse(status, offset, totalLen, data) {
  const out = new Uint8Array(16 + data.length);
  const view = new DataView(out.buffer);
  out[0] = Cmd.READ_DATA;
  view.setInt8(1, status);
  view.setUint32(4, offset, true);
  view.setUint32(8, totalLen, true);
  view.setUint32(12, data.length, true);
  out.set(data, 16);
  return out;
}

export function statusResponse(command, status, length = 16) {
  const out = new Uint8Array(length);
  out[0] = command;
  new DataView(out.buffer).setInt8(1, status);
  return out;
}

export function createFakeWatch(options = {}) {
  const state = {
    version: options.version ?? 4,
    deviceInfo: options.deviceInfo ?? { name: "InfiniTime", model: "PineTime", firmware: "1.16.1" },
    files: new Map(),
    dirs: new Set(["/"]),
    writes: [],
    current: null,
    notify: null,
    disconnectCb: null,
    freeSpaceTotal: options.freeSpaceTotal ?? 1_000_000,
    readVersionError: options.readVersionError ?? null,
    writeError: options.writeError ?? null,
    response: options.response ?? null,
    notificationBeforeWriteResolves: options.notificationBeforeWriteResolves ?? false,
    writeInFlight: false,
    readPath: null,
    maxNotificationBytes: options.maxNotificationBytes ?? 0,
  };
  if (options.files) for (const [path, data] of Object.entries(options.files)) state.files.set(path, data);
  if (options.dirs) for (const dir of options.dirs) state.dirs.add(dir);

  const parentOf = (path) => {
    const idx = path.lastIndexOf("/");
    return idx <= 0 ? "/" : path.slice(0, idx);
  };

  const readSlice = (path, chunkoff, chunksize) => {
    const file = state.files.get(path);
    if (!file) return readResponse(-2, chunkoff, 0, new Uint8Array(0));
    const declared = Math.min(chunksize, file.length); // InfiniTime 1.16.1 uses info.size
    const data = file.subarray(chunkoff, chunkoff + declared);
    return readResponse(0x01, chunkoff, file.length, data);
  };

  const handle = (packet) => {
    const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    switch (packet[0]) {
      case Cmd.READ: {
        const pathLen = view.getUint16(2, true);
        const path = decoder.decode(packet.subarray(12, 12 + pathLen));
        state.readPath = path;
        return readSlice(path, view.getUint32(4, true), view.getUint32(8, true));
      }
      case Cmd.READ_PACING: {
        return readSlice(state.readPath, view.getUint32(4, true), view.getUint32(8, true));
      }
      case Cmd.MKDIR: {
        const pathLen = view.getUint16(2, true);
        const path = decoder.decode(packet.subarray(16, 16 + pathLen));
        if (state.dirs.has(path)) return statusResponse(Cmd.MKDIR_STATUS, -17);
        if (!state.dirs.has(parentOf(path))) return statusResponse(Cmd.MKDIR_STATUS, -2);
        state.dirs.add(path);
        return statusResponse(Cmd.MKDIR_STATUS, 0x01);
      }
      case Cmd.DELETE: {
        const pathLen = view.getUint16(2, true);
        const path = decoder.decode(packet.subarray(4, 4 + pathLen));
        if (state.files.has(path)) {
          state.files.delete(path);
          return statusResponse(Cmd.DELETE_STATUS, 0x01, 2);
        }
        return statusResponse(Cmd.DELETE_STATUS, -2, 2);
      }
      case Cmd.WRITE_HEADER: {
        const pathLen = view.getUint16(2, true);
        const path = decoder.decode(packet.subarray(20, 20 + pathLen));
        const total = view.getUint32(16, true);
        if (!state.dirs.has(parentOf(path))) return response21(-2, 0, 0);
        state.current = { path, total };
        state.files.set(path, new Uint8Array(total));
        return response21(0x01, 0, Math.min(state.freeSpaceTotal, total));
      }
      case Cmd.WRITE_DATA: {
        const offset = view.getUint32(4, true);
        const length = view.getUint32(8, true);
        if (!state.current) return response21(-9, offset, 0);
        const data = packet.subarray(12, 12 + length);
        const file = state.files.get(state.current.path);
        if (offset + length > file.length) return response21(-27, offset, 0);
        file.set(data, offset);
        const freespace = Math.min(state.freeSpaceTotal, state.current.total - offset);
        return response21(0x01, offset, freespace);
      }
      default:
        return null;
    }
  };

  const emit = (bytes) => {
    let copy = bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes);
    if (state.maxNotificationBytes > 0 && copy.length > state.maxNotificationBytes) {
      copy = copy.slice(0, state.maxNotificationBytes);
    }
    queueMicrotask(() => state.notify?.(copy));
  };

  const transport = {
    async write(packet) {
      if (state.writeInFlight) {
        const err = new Error("GATT operation already in progress.");
        err.name = "NetworkError";
        throw err;
      }
      state.writeInFlight = true;
      try {
        const copy = packet instanceof Uint8Array ? packet.slice() : new Uint8Array(packet);
        state.writes.push(copy);
        if (state.writeError) {
          const err = state.writeError(copy, state);
          if (err) throw err;
        }
        let response = handle(copy);
        if (state.response) {
          const override = state.response(copy, state, response);
          if (override !== undefined) response = override;
        }
        if (response) emit(response);
        if (state.notificationBeforeWriteResolves) {
          // Notification is delivered before the browser's write promise settles.
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      } finally {
        state.writeInFlight = false;
      }
    },
    async subscribe(callback) {
      state.notify = callback;
    },
    async readVersion() {
      if (state.readVersionError) throw state.readVersionError;
      const out = new Uint8Array(2);
      new DataView(out.buffer).setUint16(0, state.version, true);
      return out;
    },
    async readDeviceInfo() {
      return { ...state.deviceInfo };
    },
    onDisconnect(cb) {
      state.disconnectCb = cb;
    },
    disconnect() {
      state.disconnectCb?.();
    },
  };

  return {
    state,
    transport,
    emit,
    disconnect: () => state.disconnectCb?.(),
    writesOf(command) {
      return state.writes.filter((p) => p[0] === command);
    },
    chunkLengths() {
      return this.writesOf(Cmd.WRITE_DATA).map((p) => new DataView(p.buffer).getUint32(8, true));
    },
    chunkOffsets() {
      return this.writesOf(Cmd.WRITE_DATA).map((p) => new DataView(p.buffer).getUint32(4, true));
    },
    file: (path) => state.files.get(path),
  };
}

export const gattError = (message = "GATT operation failed for unknown reason.") => {
  const err = new Error(message);
  err.name = "NetworkError";
  return err;
};
