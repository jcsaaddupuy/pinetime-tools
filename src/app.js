// PineTime Web Uploader — UI wiring for connect, file upload, and resource bundles.

import { BleFsError, connectWebBluetooth, WATCH_SETTING_HINT } from "./ble-fs.js";
import { applyResourceBundle, readFileEntry, uploadFiles, verifyResourceBundle } from "./flows.js";
import { drawMotionPlot } from "./plot.js";
import { CaptureBuffer, RingBuffer, samplesToCsv } from "./sensors.js";
import { parseResourceManifest } from "./zip.js";

const $ = (id) => document.getElementById(id);

const state = {
  client: null,
  connected: false,
  connecting: false,
  busy: false,
  resourceBundle: null,
  resourceError: null,
  sensors: null,
  sensor: {
    motion: null,
    steps: null,
    battery: null,
    heartRate: null,
    availability: { motion: false, steps: false, battery: false, heartRate: false },
    counts: { motion: 0, steps: 0, battery: 0, heartRate: 0 },
  },
  live: new RingBuffer(300),
  capture: new CaptureBuffer(),
  captureTimer: null,
  plotFrame: null,
};

export function log(message) {
  const el = $("log");
  const time = new Date().toLocaleTimeString();
  el.textContent += `[${time}] ${message}\n`;
  el.scrollTop = el.scrollHeight;
}

export function isSupported() {
  return typeof navigator !== "undefined" && "bluetooth" in navigator && navigator.bluetooth != null;
}

export function isSecureContextOk() {
  return typeof window !== "undefined" && window.isSecureContext === true;
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function setStatus(text) {
  $("status").textContent = text;
}

function setDeviceInfo(info = {}) {
  $("info-name").textContent = info.name ?? "-";
  $("info-model").textContent = info.model ?? "-";
  $("info-firmware").textContent = info.firmware ?? "-";
  $("info-fs-version").textContent = state.client?.version != null ? String(state.client.version) : "-";
}

function updateControls() {
  const gateOk = isSupported() && isSecureContextOk();
  $("connect-btn").disabled = !gateOk || state.connecting || state.busy || state.connected;
  $("disconnect-btn").disabled = !state.connected || state.connecting;
  $("upload-btn").disabled = !state.connected || state.busy;
  $("apply-resources-btn").disabled = !state.connected || state.busy || !state.resourceBundle;
  $("verify-resources-btn").disabled = !state.connected || state.busy || !state.resourceBundle;
  const hint = $("resource-hint");
  if (state.resourceBundle && !state.connected) {
    hint.hidden = false;
    hint.textContent = "Connect to the watch first to apply or verify this bundle.";
  } else {
    hint.hidden = true;
    hint.textContent = "";
  }
  $("sensors-refresh-btn").disabled = !state.connected || state.busy || !state.sensors;
  $("capture-start-btn").disabled =
    !state.connected || !state.sensor.availability.motion || state.capture.recording;
  $("capture-stop-btn").disabled = !state.capture.recording;
  $("capture-download-btn").disabled = state.capture.count === 0;
}

function applyGate() {
  const notice = $("gate");
  if (!isSupported()) {
    notice.hidden = false;
    notice.textContent =
      "Web Bluetooth is not available in this browser. Use desktop Chrome or Edge (Firefox and Safari are not supported).";
    return false;
  }
  if (!isSecureContextOk()) {
    notice.hidden = false;
    notice.textContent =
      "Web Bluetooth requires a secure context. Open this page over HTTPS or from http://localhost.";
    return false;
  }
  notice.hidden = true;
  notice.textContent = "";
  return true;
}

function statusLabel(status) {
  return String(status).replaceAll("_", " ");
}

function statusClass(status) {
  if (status === "done" || status === "deleted" || status === "ok") return "ok";
  if (status === "failed" || status === "mismatch" || status === "missing") return "err";
  return "muted";
}

function renderBatchList(listEl, entries, describe) {
  listEl.replaceChildren();
  for (const entry of entries) {
    const li = document.createElement("li");
    const { label, detail } = describe(entry);
    const name = document.createElement("span");
    name.textContent = label;
    li.append(name);

    if (entry.status === "uploading") {
      const progress = document.createElement("progress");
      progress.max = Math.max(1, entry.totalBytes);
      progress.value = entry.bytesSent;
      li.append(progress);
      const bytes = document.createElement("span");
      bytes.className = "muted";
      bytes.textContent = `${formatBytes(entry.bytesSent)} / ${formatBytes(entry.totalBytes)}`;
      li.append(bytes);
    } else if (entry.totalBytes != null) {
      const bytes = document.createElement("span");
      bytes.className = "muted";
      bytes.textContent = `${formatBytes(entry.bytesSent || 0)} / ${formatBytes(entry.totalBytes)}`;
      li.append(bytes);
    }

    const badge = document.createElement("span");
    badge.className = statusClass(entry.status);
    badge.textContent = statusLabel(entry.status);
    li.append(badge);

    if (detail) {
      const info = document.createElement("span");
      info.className = "muted";
      info.textContent = detail;
      li.append(info);
    }
    if (entry.error) {
      const error = document.createElement("span");
      error.className = "err";
      error.textContent = entry.error;
      li.append(error);
      li.title = entry.error;
    }
    listEl.append(li);
  }
}

function renderUploadResults(results) {
  renderBatchList($("upload-results"), results, (entry) => ({
    label: entry.path ?? entry.name,
    detail: entry.status === "not_started" ? "not started" : null,
  }));
}

function renderResourcePreview() {
  const preview = $("resource-preview");
  const uploadsEl = $("resource-uploads");
  const deletesEl = $("resource-deletes");
  uploadsEl.replaceChildren();
  deletesEl.replaceChildren();
  if (state.resourceError) {
    preview.hidden = false;
    const li = document.createElement("li");
    li.className = "err";
    li.textContent = state.resourceError;
    uploadsEl.append(li);
    return;
  }
  const bundle = state.resourceBundle;
  preview.hidden = !bundle;
  if (!bundle) return;
  for (const resource of bundle.resources) {
    const li = document.createElement("li");
    li.textContent = `${resource.filename} -> ${resource.path} (${formatBytes(resource.data.length)})`;
    uploadsEl.append(li);
  }
  for (const obsolete of bundle.obsolete) {
    const li = document.createElement("li");
    li.textContent = obsolete.since ? `${obsolete.path} (obsolete since ${obsolete.since})` : obsolete.path;
    deletesEl.append(li);
  }
  if (bundle.obsolete.length === 0) {
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = "none";
    deletesEl.append(li);
  }
}

function renderResourceResults(entries) {
  renderBatchList($("resource-results"), entries, (entry) => ({
    label: entry.kind === "resource" ? `${entry.label} -> ${entry.path}` : `${entry.path}${entry.since ? ` (since ${entry.since})` : ""}`,
    detail: entry.kind === "obsolete" ? "obsolete" : null,
  }));
}

function renderVerifyResults(entries) {
  renderBatchList($("resource-results"), entries, (entry) => ({
    label: `${entry.label} -> ${entry.path}`,
    detail:
      entry.status === "ok"
        ? `${formatBytes(entry.expectedBytes)} match`
        : entry.firstDiffOffset != null
          ? `first diff at offset ${entry.firstDiffOffset}`
          : null,
  }));
}

function nowMs() {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function renderSensorAvailability() {
  const el = $("sensor-availability");
  if (!state.connected) {
    el.textContent = "Not connected";
    return;
  }
  const a = state.sensor.availability;
  const available = [];
  const unavailable = [];
  for (const [key, label] of [
    ["motion", "Motion"],
    ["steps", "Steps"],
    ["battery", "Battery"],
    ["heartRate", "Heart rate"],
  ]) {
    (a[key] ? available : unavailable).push(label);
  }
  if (available.length === 0) {
    el.textContent = "No sensors available on this watch";
  } else {
    el.textContent =
      `Available: ${available.join(", ")}` +
      (unavailable.length > 0 ? ` — unavailable: ${unavailable.join(", ")}` : "");
  }
}

function renderSensorReadouts() {
  const m = state.sensor.motion;
  $("sensor-x").textContent = m ? `${m.x} (${m.xG.toFixed(3)} g)` : "-";
  $("sensor-y").textContent = m ? `${m.y} (${m.yG.toFixed(3)} g)` : "-";
  $("sensor-z").textContent = m ? `${m.z} (${m.zG.toFixed(3)} g)` : "-";
  $("sensor-steps").textContent = state.sensor.steps != null ? String(state.sensor.steps) : "-";
  $("sensor-battery").textContent = state.sensor.battery != null ? `${state.sensor.battery} %` : "-";
  $("sensor-hr").textContent = state.sensor.heartRate != null ? `${state.sensor.heartRate} bpm` : "-";
  $("sensor-hr-hint").hidden = !(
    state.connected &&
    state.sensor.availability.heartRate &&
    state.sensor.heartRate == null
  );
  const stream = $("sensor-stream");
  if (state.connected) {
    const c = state.sensor.counts;
    stream.hidden = false;
    stream.textContent = `Notifications received: motion ${c.motion} · steps ${c.steps} · battery ${c.battery} · heart rate ${c.heartRate}`;
  } else {
    stream.hidden = true;
    stream.textContent = "";
  }
}

function schedulePlot() {
  if (typeof requestAnimationFrame !== "function") return;
  if (state.plotFrame != null) return;
  state.plotFrame = requestAnimationFrame(() => {
    state.plotFrame = null;
    drawMotionPlot($("motion-plot"), state.live.toArray());
  });
}

function renderCaptureStatus() {
  const el = $("capture-status");
  const cap = state.capture;
  const seconds = (cap.durationMs(nowMs()) / 1000).toFixed(1);
  if (cap.recording) {
    el.textContent = `Capturing: ${cap.count} sample(s) · ${seconds} s${cap.full ? " (buffer full)" : ""}`;
  } else if (cap.count > 0) {
    el.textContent = `Stopped: ${cap.count} sample(s) · ${seconds} s`;
  } else {
    el.textContent = "No capture";
  }
}

function onMotion(values) {
  state.sensor.counts.motion++;
  state.sensor.motion = values;
  const t = nowMs();
  state.live.push({ t, x: values.x, y: values.y, z: values.z });
  if (state.capture.recording) {
    state.capture.add({ x: values.x, y: values.y, z: values.z }, t);
    renderCaptureStatus();
  }
  renderSensorReadouts();
  schedulePlot();
}

function onSteps(value) {
  state.sensor.counts.steps++;
  state.sensor.steps = value;
  renderSensorReadouts();
}

function onBattery(value) {
  state.sensor.counts.battery++;
  state.sensor.battery = value;
  renderSensorReadouts();
}

function onHeartRate(value) {
  state.sensor.counts.heartRate++;
  state.sensor.heartRate = value;
  renderSensorReadouts();
}

function onAvailability(availability) {
  state.sensor.availability = availability;
  renderSensorAvailability();
  updateControls();
}

function resetSensors() {
  if (state.sensors) {
    const sensors = state.sensors;
    state.sensors = null;
    sensors.stop().catch((err) => log(`Stopping sensors failed: ${err?.message ?? err}`));
  }
  state.sensor = {
    motion: null,
    steps: null,
    battery: null,
    heartRate: null,
    availability: { motion: false, steps: false, battery: false, heartRate: false },
    counts: { motion: 0, steps: 0, battery: 0, heartRate: 0 },
  };
  state.live.clear();
  if (state.capture.recording) {
    state.capture.stop(nowMs());
  }
  if (state.captureTimer != null) {
    clearInterval(state.captureTimer);
    state.captureTimer = null;
  }
  renderSensorAvailability();
  renderSensorReadouts();
  renderCaptureStatus();
  schedulePlot();
  updateControls();
}

function startCapture() {
  if (!state.sensors || !state.sensor.availability.motion) return;
  if (state.capture.recording) return;
  state.capture.start(nowMs());
  if (state.captureTimer == null) state.captureTimer = setInterval(renderCaptureStatus, 200);
  log("Motion capture started");
  renderCaptureStatus();
  updateControls();
}

function stopCapture() {
  if (!state.capture.recording) return;
  state.capture.stop(nowMs());
  if (state.captureTimer != null) {
    clearInterval(state.captureTimer);
    state.captureTimer = null;
  }
  log(`Motion capture stopped: ${state.capture.count} sample(s)`);
  renderCaptureStatus();
  updateControls();
}

function downloadCsv() {
  if (state.capture.count === 0) return;
  const csv = samplesToCsv(state.capture.samples);
  const blob = new Blob([csv], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  anchor.href = url;
  anchor.download = `pinetime-motion-${stamp}.csv`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  log(`Exported ${state.capture.count} sample(s) to CSV`);
}

async function onRefreshSensors() {
  if (!state.sensors || state.busy) return;
  state.busy = true;
  updateControls();
  try {
    log("Refreshing sensor values…");
    await state.sensors.refresh();
    log("Sensor values refreshed");
  } catch (err) {
    log(`Sensor refresh failed: ${err?.message ?? err}`);
  } finally {
    state.busy = false;
    updateControls();
  }
}

function handleDisconnect() {
  state.connected = false;
  state.client = null;
  resetSensors();
  setDeviceInfo({});
  setStatus("Disconnected");
  updateControls();
}

async function onConnect() {
  if (state.connecting || state.busy) return;
  state.connecting = true;
  setStatus("Connecting…");
  updateControls();
  try {
    const { client, sensors } = await connectWebBluetooth({
      onLog: log,
      onDisconnect: handleDisconnect,
      onDeviceDisconnect: handleDisconnect,
      onMotion,
      onSteps,
      onBattery,
      onHeartRate,
      onAvailability,
    });
    state.client = client;
    state.sensors = sensors;
    state.connected = true;
    setDeviceInfo(client.deviceInfo);
    setStatus(`Connected to ${client.deviceInfo?.name ?? "InfiniTime"}`);
    log(`Connected. FS version ${client.version}`);
    renderSensorAvailability();
    renderSensorReadouts();
    renderCaptureStatus();
    schedulePlot();
  } catch (err) {
    state.client = null;
    state.connected = false;
    setDeviceInfo({});
    const message = err?.message ?? String(err);
    setStatus(err instanceof BleFsError && err.message === "No device selected" ? "No device selected" : `Connection failed: ${message}`);
    log(`Connection failed: ${message}`);
    if (err instanceof BleFsError && err.hint) log(err.hint);
  } finally {
    state.connecting = false;
    updateControls();
  }
}

function onDisconnect() {
  if (state.client) state.client.disconnect();
  handleDisconnect();
}

async function onUpload() {
  if (!state.client || state.busy) return;
  const fileInput = $("file-input");
  const files = Array.from(fileInput.files ?? []);
  if (files.length === 0) {
    log("Choose at least one file to upload.");
    return;
  }
  const targetDir = $("target-dir").value.trim() || "/";
  state.busy = true;
  updateControls();
  try {
    log(`Uploading ${files.length} file(s) to ${targetDir}…`);
    const entries = await Promise.all(files.map(readFileEntry));
    const { results, stopped } = await uploadFiles(state.client, entries, {
      targetDir,
      onUpdate: (_entry, all) => renderUploadResults(all),
    });
    const done = results.filter((r) => r.status === "done").length;
    const failed = results.filter((r) => r.status === "failed");
    if (failed.length > 0) {
      log(`Upload stopped: ${done} done, ${failed.length} failed (${failed[0].name}: ${failed[0].error})`);
    } else {
      log(`Upload complete: ${done} file(s) uploaded to ${targetDir}`);
    }
    renderUploadResults(results);
    void stopped;
  } catch (err) {
    log(`Upload failed: ${err?.message ?? err}`);
    if (err instanceof BleFsError && err.hint) log(err.hint);
  } finally {
    state.busy = false;
    updateControls();
  }
}

async function onResourceSelected() {
  const input = $("resource-input");
  const file = input.files?.[0];
  state.resourceBundle = null;
  state.resourceError = null;
  renderResourcePreview();
  if (!file) {
    updateControls();
    return;
  }
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const bundle = await parseResourceManifest(bytes);
    state.resourceBundle = bundle;
    log(
      `Resource bundle ${file.name}: ${bundle.resources.length} resource(s), ${bundle.obsolete.length} obsolete file(s)`,
    );
  } catch (err) {
    state.resourceError = err?.message ?? String(err);
    log(`Invalid resource bundle: ${state.resourceError}`);
  }
  renderResourcePreview();
  updateControls();
}

async function onApplyResources() {
  if (!state.client || !state.resourceBundle || state.busy) return;
  state.busy = true;
  updateControls();
  try {
    const bundle = state.resourceBundle;
    log(`Applying resource bundle: ${bundle.resources.length} upload(s), ${bundle.obsolete.length} deletion(s)…`);
    const { entries } = await applyResourceBundle(state.client, bundle, {
      onUpdate: (_entry, all) => renderResourceResults(all),
    });
    renderResourceResults(entries);
    const done = entries.filter((e) => e.status === "done").length;
    const deleted = entries.filter((e) => e.status === "deleted" || e.status === "absent").length;
    const failed = entries.filter((e) => e.status === "failed");
    if (failed.length > 0) {
      log(`Resource apply stopped: ${done} uploaded, ${deleted} obsolete handled, failed at ${failed[0].path}: ${failed[0].error}`);
    } else {
      log(`Resource bundle applied: ${done} uploaded, ${deleted} obsolete handled`);
    }
  } catch (err) {
    log(`Resource apply failed: ${err?.message ?? err}`);
    if (err instanceof BleFsError && err.hint) log(err.hint);
  } finally {
    state.busy = false;
    updateControls();
  }
}

async function onVerifyResources() {
  if (!state.client || !state.resourceBundle || state.busy) return;
  state.busy = true;
  updateControls();
  try {
    log(`Verifying ${state.resourceBundle.resources.length} resource file(s) against the watch…`);
    const { entries } = await verifyResourceBundle(state.client, state.resourceBundle, {
      onUpdate: (_entry, all) => renderVerifyResults(all),
    });
    renderVerifyResults(entries);
    const ok = entries.filter((e) => e.status === "ok").length;
    const bad = entries.filter((e) => e.status === "mismatch" || e.status === "missing" || e.status === "failed");
    if (bad.length === 0) {
      log(`Verification passed: ${ok} file(s) match the bundle byte-for-byte`);
    } else {
      log(`Verification failed at ${bad[0].path}: ${bad[0].error} (${ok} file(s) ok)`);
    }
  } catch (err) {
    log(`Verification failed: ${err?.message ?? err}`);
    if (err instanceof BleFsError && err.hint) log(err.hint);
  } finally {
    state.busy = false;
    updateControls();
  }
}

function wireTabs() {
  const tabs = [
    { tab: "tab-assets", panel: "panel-assets" },
    { tab: "tab-sensors", panel: "panel-sensors" },
  ];
  const select = (id) => {
    for (const t of tabs) {
      const active = t.tab === id;
      $(t.tab).classList.toggle("active", active);
      $(t.tab).setAttribute("aria-selected", active ? "true" : "false");
      $(t.panel).hidden = !active;
    }
    if (id === "tab-sensors") schedulePlot();
  };
  for (const t of tabs) $(t.tab).addEventListener("click", () => select(t.tab));
  select("tab-assets");
}

if (typeof document !== "undefined") {
  const gateOk = applyGate();
  $("connect-btn").addEventListener("click", onConnect);
  $("disconnect-btn").addEventListener("click", onDisconnect);
  $("sensors-refresh-btn").addEventListener("click", onRefreshSensors);
  $("capture-start-btn").addEventListener("click", startCapture);
  $("capture-stop-btn").addEventListener("click", stopCapture);
  $("capture-download-btn").addEventListener("click", downloadCsv);
  $("upload-btn").addEventListener("click", onUpload);
  $("resource-input").addEventListener("change", onResourceSelected);
  $("apply-resources-btn").addEventListener("click", onApplyResources);
  $("verify-resources-btn").addEventListener("click", onVerifyResources);
  $("file-input").addEventListener("change", () => {
    const files = Array.from($("file-input").files ?? []);
    log(files.length === 0 ? "File selection cleared." : `Selected ${files.length} file(s): ${files.map((f) => f.name).join(", ")}`);
  });
  wireTabs();
  renderSensorAvailability();
  renderSensorReadouts();
  renderCaptureStatus();
  updateControls();
  log(gateOk ? "Ready. Connect to an InfiniTime watch." : "Browser gate: connection disabled.");
  if (gateOk) {
    log(`Reminder: ${WATCH_SETTING_HINT}`);
  }
}
