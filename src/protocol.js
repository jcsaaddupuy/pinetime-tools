// InfiniTime BLE FS protocol codec (pure, no browser/Node-specific APIs).
// Wire reference: InfiniTime/doc/BLEFS.md and src/components/ble/FSService.{h,cpp}.
// All multi-byte integers are little-endian.

export const FS_SERVICE_UUID = 0xfebb;
export const FS_VERSION_CHAR_UUID = "adaf0100-4669-6c65-5472-616e73666572";
export const FS_TRANSFER_CHAR_UUID = "adaf0200-4669-6c65-5472-616e73666572";
export const DEVICE_INFO_SERVICE_UUID = 0x180a;
export const MODEL_CHAR_UUID = 0x2a28;
export const FIRMWARE_CHAR_UUID = 0x2a26;

export const Status = Object.freeze({
  SUCCESS: 0x01,
  EXISTS: -17,
  NO_ENTRY: -2,
  NO_SPACE: -28,
});

export const Cmd = Object.freeze({
  READ: 0x10,
  READ_DATA: 0x11,
  READ_PACING: 0x12,
  WRITE_HEADER: 0x20,
  WRITE_RESPONSE: 0x21,
  WRITE_DATA: 0x22,
  DELETE: 0x30,
  DELETE_STATUS: 0x31,
  MKDIR: 0x40,
  MKDIR_STATUS: 0x41,
  LISTDIR: 0x50,
  LISTDIR_ENTRY: 0x51,
  MOVE: 0x60,
  MOVE_STATUS: 0x61,
});

export const MAX_PATH_BYTES = 255;

const LFS_ERRORS = new Map([
  [-2, "No such file or directory"],
  [-5, "I/O error"],
  [-9, "Bad file descriptor"],
  [-12, "Out of memory"],
  [-13, "Permission denied"],
  [-17, "File or directory exists"],
  [-20, "Not a directory"],
  [-21, "Is a directory"],
  [-22, "Invalid argument"],
  [-27, "File too large"],
  [-28, "No space left on device"],
  [-36, "Name too long"],
  [-39, "Directory not empty"],
  [-61, "No attribute or data"],
  [-84, "Corrupted filesystem"],
]);

export function lfsErrorMessage(code) {
  return LFS_ERRORS.get(code) ?? "Unknown LittleFS error";
}

/** True when a status byte (already read as signed int8) denotes success. */
export function isSuccess(status) {
  return status === Status.SUCCESS;
}

/**
 * Write responses (0x21) are lenient: InfiniTime <= 1.16.1 leaves the status byte
 * uninitialized on success, so only negative values (LittleFS error codes) mean failure.
 */
export function isWriteResponseSuccess(status) {
  return status >= 0;
}

/** Human-readable text for a status byte, including the raw numeric code on failure. */
export function formatStatus(status) {
  if (isSuccess(status)) return "success";
  return `${lfsErrorMessage(status)} (LittleFS ${status})`;
}

/** Error carrying the watch-reported LittleFS status. */
export class FsStatusError extends Error {
  constructor(status, context) {
    super(context ? `${context}: ${formatStatus(status)}` : formatStatus(status));
    this.name = "FsStatusError";
    this.status = status;
  }
}

/** Normalize a watch path: strip duplicate/trailing slashes, keep leading "/". */
export function normalizePath(path) {
  if (typeof path !== "string" || path.length === 0) {
    throw new TypeError("Path must be a non-empty string");
  }
  if (!path.startsWith("/")) {
    throw new Error(`Path must be absolute (start with "/"): ${path}`);
  }
  if (path.includes("\0")) {
    throw new Error("Path must not contain NUL bytes");
  }
  const segments = path.split("/").filter((s) => s !== "");
  if (segments.some((s) => s === "." || s === "..")) {
    throw new Error(`Path must not contain "." or ".." segments: ${path}`);
  }
  return "/" + segments.join("/");
}

/** Validate and UTF-8 encode a watch path; returns { path, bytes }. */
export function encodePath(path) {
  const normalized = normalizePath(path);
  const bytes = new TextEncoder().encode(normalized);
  if (bytes.length > MAX_PATH_BYTES) {
    throw new Error(`Path is too long (${bytes.length} UTF-8 bytes, max ${MAX_PATH_BYTES}): ${normalized}`);
  }
  return { path: normalized, bytes };
}

export function parentDir(path) {
  const { path: normalized } = encodePath(path);
  const idx = normalized.lastIndexOf("/");
  return idx <= 0 ? "/" : normalized.slice(0, idx);
}

function writeU64(view, offset, value) {
  if (typeof view.setBigUint64 === "function") {
    view.setBigUint64(offset, BigInt(value), true);
  } else {
    const big = BigInt(value);
    view.setUint32(offset, Number(big & 0xffffffffn), true);
    view.setUint32(offset + 4, Number((big >> 32n) & 0xffffffffn), true);
  }
}

function readU64(view, offset) {
  if (typeof view.getBigUint64 === "function") {
    return view.getBigUint64(offset, true);
  }
  return BigInt(view.getUint32(offset, true)) | (BigInt(view.getUint32(offset + 4, true)) << 32n);
}

/** Build a 0x20 write header packet: 20 fixed bytes + UTF-8 path. */
export function encodeWriteHeader(path, { offset = 0, totalSize, modTimeNs = 0n } = {}) {
  const { bytes: pathBytes } = encodePath(path);
  if (!Number.isInteger(totalSize) || totalSize < 0 || totalSize > 0xffffffff) {
    throw new RangeError(`totalSize must be an unsigned 32-bit integer, got ${totalSize}`);
  }
  const out = new Uint8Array(20 + pathBytes.length);
  const view = new DataView(out.buffer);
  out[0] = Cmd.WRITE_HEADER;
  out[1] = 0;
  view.setUint16(2, pathBytes.length, true);
  view.setUint32(4, offset >>> 0, true);
  writeU64(view, 8, modTimeNs);
  view.setUint32(16, totalSize >>> 0, true);
  out.set(pathBytes, 20);
  return out;
}

/** Build a 0x22 write data packet: 12 fixed bytes + data. */
export function encodeWriteData(offset, data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const out = new Uint8Array(12 + bytes.length);
  const view = new DataView(out.buffer);
  out[0] = Cmd.WRITE_DATA;
  out[1] = 0x01;
  out[2] = 0;
  out[3] = 0;
  view.setUint32(4, offset >>> 0, true);
  view.setUint32(8, bytes.length >>> 0, true);
  out.set(bytes, 12);
  return out;
}

/** Build a 0x30 delete packet: 4 fixed bytes + UTF-8 path. */
export function encodeDelete(path) {
  const { bytes: pathBytes } = encodePath(path);
  const out = new Uint8Array(4 + pathBytes.length);
  const view = new DataView(out.buffer);
  out[0] = Cmd.DELETE;
  out[1] = 0;
  view.setUint16(2, pathBytes.length, true);
  out.set(pathBytes, 4);
  return out;
}

/** Build a 0x40 make-directory packet: 16 fixed bytes + UTF-8 path. */
export function encodeMkdir(path, { modTimeNs = 0n } = {}) {
  const { bytes: pathBytes } = encodePath(path);
  const out = new Uint8Array(16 + pathBytes.length);
  const view = new DataView(out.buffer);
  out[0] = Cmd.MKDIR;
  out[1] = 0;
  view.setUint16(2, pathBytes.length, true);
  view.setUint32(4, 0, true);
  writeU64(view, 8, modTimeNs);
  out.set(pathBytes, 16);
  return out;
}

/** Build a 0x10 read header packet: 12 fixed bytes + UTF-8 path. */
export function encodeReadHeader(path, { offset = 0, chunkSize = 128 } = {}) {
  const { bytes: pathBytes } = encodePath(path);
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > 0xffff) {
    throw new RangeError(`chunkSize must be a positive 32-bit integer, got ${chunkSize}`);
  }
  const out = new Uint8Array(12 + pathBytes.length);
  const view = new DataView(out.buffer);
  out[0] = Cmd.READ;
  out[1] = 0;
  view.setUint16(2, pathBytes.length, true);
  view.setUint32(4, offset >>> 0, true);
  view.setUint32(8, chunkSize >>> 0, true);
  out.set(pathBytes, 12);
  return out;
}

/** Build a 0x12 read pacing packet: 12 fixed bytes. */
export function encodeReadPacing(offset, chunkSize) {
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > 0xffff) {
    throw new RangeError(`chunkSize must be a positive 32-bit integer, got ${chunkSize}`);
  }
  const out = new Uint8Array(12);
  const view = new DataView(out.buffer);
  out[0] = Cmd.READ_PACING;
  out[1] = 0x01;
  out[2] = 0;
  out[3] = 0;
  view.setUint32(4, offset >>> 0, true);
  view.setUint32(8, chunkSize >>> 0, true);
  return out;
}

/** Parse a 0x11 read data response: 16 fixed bytes + chunk. */
export function parseReadResponse(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (buf.length < 16) {
    throw new Error(`Short 0x11 response: ${buf.length} bytes, expected at least 16`);
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const command = buf[0];
  if (command !== Cmd.READ_DATA) {
    throw new Error(`Unexpected command in read response: 0x${command.toString(16)}`);
  }
  const status = view.getInt8(1);
  const offset = view.getUint32(4, true);
  const totalLen = view.getUint32(8, true);
  const chunkLen = view.getUint32(12, true);
  const available = buf.length - 16;
  const data = buf.slice(16, 16 + Math.min(chunkLen, available));
  return {
    command,
    status,
    success: isSuccess(status),
    offset,
    totalLen,
    chunkLen,
    data,
    truncated: available < chunkLen,
  };
}

/** Parse a 0x21 write pacing response (exactly 20 bytes packed). */
export function parseWriteResponse(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (buf.length < 20) {
    throw new Error(`Short 0x21 response: ${buf.length} bytes, expected 20`);
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const command = buf[0];
  if (command !== Cmd.WRITE_RESPONSE) {
    throw new Error(`Unexpected command in write response: 0x${command.toString(16)}`);
  }
  const status = view.getInt8(1);
  return {
    command,
    status,
    success: isSuccess(status),
    offset: view.getUint32(4, true),
    modTime: readU64(view, 8),
    freespace: view.getUint32(16, true),
  };
}

/** Parse any simple status response (0x31 delete, 0x41 mkdir): command + signed status. */
export function parseStatusResponse(bytes, expectedCommand) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (buf.length < 2) {
    throw new Error(`Short status response: ${buf.length} bytes, expected at least 2`);
  }
  const command = buf[0];
  if (expectedCommand !== undefined && command !== expectedCommand) {
    throw new Error(`Unexpected status command: 0x${command.toString(16)}, expected 0x${expectedCommand.toString(16)}`);
  }
  const status = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getInt8(1);
  return { command, status, success: isSuccess(status) };
}
