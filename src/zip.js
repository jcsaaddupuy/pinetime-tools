// Minimal ZIP reader for InfiniTime resource bundles (stored + deflate entries).
// Uses DecompressionStream("deflate-raw"), available in Chrome 103+ and modern Node.

import { encodePath } from "./protocol.js";

export class ZipError extends Error {
  constructor(message) {
    super(message);
    this.name = "ZipError";
  }
}

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const MAX_COMMENT = 0xffff;

function findEocd(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const stop = Math.max(0, bytes.length - 22 - MAX_COMMENT);
  for (let i = bytes.length - 22; i >= stop; i--) {
    if (view.getUint32(i, true) === EOCD_SIG) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + 22 + commentLen === bytes.length) return i;
    }
  }
  throw new ZipError("Not a ZIP file (end of central directory not found)");
}

function decodeName(bytes) {
  return new TextDecoder("utf-8").decode(bytes);
}

/**
 * Open a ZIP archive from its bytes.
 * Returns { names, has(name), read(name) } where read() yields a Uint8Array.
 */
export async function openZip(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const eocd = findEocd(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (eocd >= 20 && view.getUint32(eocd - 20, true) === ZIP64_LOCATOR_SIG) {
    throw new ZipError("ZIP64 archives are not supported");
  }
  const totalEntries = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new ZipError("ZIP64 archives are not supported");
  }
  if (cdOffset + cdSize > bytes.length) {
    throw new ZipError("Invalid ZIP: central directory out of bounds");
  }

  const entries = new Map();
  let pos = cdOffset;
  for (let n = 0; n < totalEntries; n++) {
    if (pos + 46 > bytes.length || view.getUint32(pos, true) !== CD_SIG) {
      throw new ZipError("Invalid ZIP: bad central directory entry");
    }
    const flags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    const name = decodeName(bytes.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;

    if (flags & 0x0001) throw new ZipError(`Encrypted ZIP entries are not supported: ${name}`);
    if (method !== 0 && method !== 8) {
      throw new ZipError(`Unsupported compression method ${method} for ${name}`);
    }
    if (name.endsWith("/")) continue; // directory entry
    entries.set(name, { name, method, compressedSize, uncompressedSize, localOffset });
  }

  const read = async (name) => {
    const entry = entries.get(name);
    if (!entry) throw new ZipError(`No such entry in ZIP: ${name}`);
    const { localOffset, compressedSize, method } = entry;
    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== LFH_SIG) {
      throw new ZipError(`Invalid ZIP: bad local header for ${name}`);
    }
    const nameLen = view.getUint16(localOffset + 26, true);
    const extraLen = view.getUint16(localOffset + 28, true);
    const start = localOffset + 30 + nameLen + extraLen;
    if (start + compressedSize > bytes.length) {
      throw new ZipError(`Invalid ZIP: data out of bounds for ${name}`);
    }
    const compressed = bytes.subarray(start, start + compressedSize);
    if (method === 0) return compressed.slice();
    if (typeof DecompressionStream !== "function") {
      throw new ZipError("Deflate ZIP entries require DecompressionStream support");
    }
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  };

  return {
    names: [...entries.keys()],
    has: (name) => entries.has(name),
    read,
  };
}

const MANIFEST_NAME = "resources.json";

function validateDeclaredPath(path, label) {
  if (typeof path !== "string" || path.length === 0) {
    throw new ZipError(`${label} must be a non-empty string`);
  }
  if (path.endsWith("/")) {
    throw new ZipError(`${label} must not end with "/": ${path}`);
  }
  try {
    encodePath(path);
  } catch (err) {
    throw new ZipError(`Invalid ${label} "${path}": ${err.message}`);
  }
}

/**
 * Parse and validate an InfiniTime resource bundle ZIP (resources.json + referenced files).
 * Returns { resources: [{filename, path, data}], obsolete: [{path, since}] }.
 */
export async function parseResourceManifest(input) {
  const zip = await openZip(input);
  if (!zip.has(MANIFEST_NAME)) {
    throw new ZipError(`Resource bundle does not contain ${MANIFEST_NAME}`);
  }
  const manifestBytes = await zip.read(MANIFEST_NAME);
  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder("utf-8").decode(manifestBytes));
  } catch (err) {
    throw new ZipError(`Invalid ${MANIFEST_NAME}: ${err.message}`);
  }
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new ZipError(`Invalid ${MANIFEST_NAME}: expected a JSON object`);
  }
  if (!Array.isArray(manifest.resources)) {
    throw new ZipError(`Invalid ${MANIFEST_NAME}: "resources" must be an array`);
  }
  const obsoleteInput = manifest.obsolete_files ?? [];
  if (!Array.isArray(obsoleteInput)) {
    throw new ZipError(`Invalid ${MANIFEST_NAME}: "obsolete_files" must be an array`);
  }

  const resources = [];
  for (const [index, entry] of manifest.resources.entries()) {
    if (entry === null || typeof entry !== "object") {
      throw new ZipError(`Invalid ${MANIFEST_NAME}: resources[${index}] must be an object`);
    }
    if (typeof entry.filename !== "string" || entry.filename.length === 0) {
      throw new ZipError(`Invalid ${MANIFEST_NAME}: resources[${index}].filename must be a non-empty string`);
    }
    if (!zip.has(entry.filename)) {
      throw new ZipError(`${MANIFEST_NAME} references missing package file: ${entry.filename}`);
    }
    validateDeclaredPath(entry.path, `resources[${index}].path`);
    resources.push({ filename: entry.filename, path: entry.path, data: await zip.read(entry.filename) });
  }

  const obsolete = [];
  for (const [index, entry] of obsoleteInput.entries()) {
    if (entry === null || typeof entry !== "object") {
      throw new ZipError(`Invalid ${MANIFEST_NAME}: obsolete_files[${index}] must be an object`);
    }
    validateDeclaredPath(entry.path, `obsolete_files[${index}].path`);
    if (entry.since !== undefined && typeof entry.since !== "string") {
      throw new ZipError(`Invalid ${MANIFEST_NAME}: obsolete_files[${index}].since must be a string`);
    }
    obsolete.push({ path: entry.path, since: entry.since ?? "" });
  }

  return { resources, obsolete };
}
