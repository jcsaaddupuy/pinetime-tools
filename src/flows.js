// Upload flows: generic file batch and InfiniTime resource bundle apply.

import { encodePath, FsStatusError } from "./protocol.js";

/** Join a watch directory and a plain file name into a validated watch path. */
export function joinWatchPath(dir, name) {
  const base = encodePath(dir).path;
  if (typeof name !== "string" || name.length === 0) {
    throw new Error("File name must be a non-empty string");
  }
  if (name.includes("/") || name === "." || name === "..") {
    throw new Error(`Invalid file name: ${name}`);
  }
  return base === "/" ? `/${name}` : `${base}/${name}`;
}

/** Map a File/Blob-like into the {name, data} shape the flow expects. */
export async function readFileEntry(file) {
  return { name: file.name, data: new Uint8Array(await file.arrayBuffer()) };
}

/**
 * Upload files sequentially to targetDir, stopping on the first failure.
 * Returns { results: [{name, path, status, bytesSent, totalBytes, error}], stopped }.
 */
export async function uploadFiles(client, files, { targetDir = "/", onUpdate = () => {} } = {}) {
  try {
    encodePath(targetDir);
  } catch (err) {
    throw new Error(`Invalid target directory: ${err.message}`);
  }
  const results = files.map((file) => ({
    name: file.name,
    path: null,
    status: "pending",
    bytesSent: 0,
    totalBytes: file.data.length,
    error: null,
  }));
  let stopped = false;
  for (let i = 0; i < files.length; i++) {
    const entry = results[i];
    if (stopped) {
      entry.status = "not_started";
      onUpdate(entry, results);
      continue;
    }
    try {
      entry.path = joinWatchPath(targetDir, entry.name);
    } catch (err) {
      entry.status = "failed";
      entry.error = err.message;
      stopped = true;
      onUpdate(entry, results);
      continue;
    }
    entry.status = "uploading";
    onUpdate(entry, results);
    try {
      const res = await client.writeFile(entry.path, files[i].data, {
        onProgress: (sent, total) => {
          entry.bytesSent = sent;
          entry.totalBytes = total;
          onUpdate(entry, results);
        },
      });
      entry.bytesSent = res.bytesWritten;
      entry.totalBytes = res.bytesWritten;
      entry.status = "done";
      onUpdate(entry, results);
    } catch (err) {
      entry.status = "failed";
      entry.error = err?.message ?? String(err);
      stopped = true;
      onUpdate(entry, results);
    }
  }
  return { results, stopped };
}

/** Return the index of the first differing byte, or -1 when identical. */
export function compareBytes(expected, actual) {
  const shared = Math.min(expected.length, actual.length);
  for (let i = 0; i < shared; i++) {
    if (expected[i] !== actual[i]) return i;
  }
  return expected.length === actual.length ? -1 : shared;
}

/**
 * Read each resource file back from the watch and compare it with the bundle bytes.
 * Returns { entries: [{kind: "verify", label, path, expectedBytes, actualBytes, firstDiffOffset, status, error}], stopped }.
 */
export async function verifyResourceBundle(client, bundle, { onUpdate = () => {} } = {}) {
  const entries = bundle.resources.map((resource) => ({
    kind: "verify",
    label: resource.filename,
    path: resource.path,
    expectedBytes: resource.data.length,
    actualBytes: null,
    firstDiffOffset: null,
    status: "pending",
    error: null,
  }));
  let stopped = false;
  for (let i = 0; i < bundle.resources.length; i++) {
    const entry = entries[i];
    if (stopped) {
      entry.status = "not_started";
      onUpdate(entry, entries);
      continue;
    }
    entry.status = "verifying";
    onUpdate(entry, entries);
    try {
      const actual = await client.readFile(entry.path);
      entry.actualBytes = actual.length;
      const expected = bundle.resources[i].data;
      const diff = compareBytes(expected, actual);
      if (diff === -1) {
        entry.status = "ok";
      } else {
        entry.firstDiffOffset = diff;
        entry.status = "mismatch";
        entry.error =
          expected.length !== actual.length
            ? `Size mismatch: bundle has ${expected.length} bytes, watch has ${actual.length} bytes (first difference at offset ${diff})`
            : `First difference at byte offset ${diff}`;
        stopped = true;
      }
    } catch (err) {
      if (err instanceof FsStatusError && err.status === -2) {
        entry.status = "missing";
        entry.error = "File is missing on the watch";
      } else {
        entry.status = "failed";
        entry.error = err?.message ?? String(err);
      }
      stopped = true;
    }
    onUpdate(entry, entries);
  }
  return { entries, stopped };
}

/**
 * Apply a parsed resource bundle: upload each resource in manifest order, then delete
 * obsolete files. Stops on the first failure. resources.json is never uploaded.
 * Returns { entries: [...], stopped }.
 */
export async function applyResourceBundle(client, bundle, { onUpdate = () => {} } = {}) {
  const entries = [
    ...bundle.resources.map((resource) => ({
      kind: "resource",
      label: resource.filename,
      path: resource.path,
      data: resource.data,
      bytesSent: 0,
      totalBytes: resource.data.length,
      status: "pending",
      error: null,
    })),
    ...bundle.obsolete.map((entry) => ({
      kind: "obsolete",
      label: entry.path,
      path: entry.path,
      since: entry.since,
      status: "pending",
      error: null,
    })),
  ];
  let stopped = false;
  for (const entry of entries) {
    if (stopped) {
      entry.status = "not_started";
      onUpdate(entry, entries);
      continue;
    }
    if (entry.kind === "resource") {
      entry.status = "uploading";
      onUpdate(entry, entries);
      try {
        const res = await client.writeFile(entry.path, entry.data, {
          onProgress: (sent, total) => {
            entry.bytesSent = sent;
            entry.totalBytes = total;
            onUpdate(entry, entries);
          },
        });
        entry.bytesSent = res.bytesWritten;
        entry.totalBytes = res.bytesWritten;
        entry.status = "done";
        onUpdate(entry, entries);
      } catch (err) {
        entry.status = "failed";
        entry.error = err?.message ?? String(err);
        stopped = true;
        onUpdate(entry, entries);
      }
    } else {
      entry.status = "deleting";
      onUpdate(entry, entries);
      try {
        const res = await client.deleteFile(entry.path);
        entry.status = res.missing ? "absent" : "deleted";
        onUpdate(entry, entries);
      } catch (err) {
        entry.status = "failed";
        entry.error = err?.message ?? String(err);
        stopped = true;
        onUpdate(entry, entries);
      }
    }
  }
  return { entries, stopped };
}
