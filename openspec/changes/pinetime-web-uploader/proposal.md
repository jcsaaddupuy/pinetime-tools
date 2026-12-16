# Proposal

## Why

There is no quick way on this machine to push files to a PineTime running InfiniTime: Gadgetbridge/Amazfish/ITD all require installing native tooling. The watch exposes its filesystem over BLE (service `0xFEBB`, the BLE FS protocol), and Chrome on macOS supports Web Bluetooth natively. A small static web app can connect to the watch, upload arbitrary files, and apply the official `infinitime-resources-x.y.z.zip` bundle (fonts, images, `resources.json`) from the browser with no install beyond Chrome.

## What Changes

- New static web app (vanilla HTML/CSS/ES modules, no build step) served from `localhost`, targeting desktop Chrome on macOS.
- Connect to an InfiniTime watch via Web Bluetooth, discover the BLE FS service `0xFEBB`, read the FS protocol version, and handle disconnects.
- Implement the BLE FS write path: `0x20` header + paced `0x22` data chunks confirmed by `0x21` notifications, with adaptive chunk sizing and readable LittleFS error mapping.
- Generic file upload: pick one or more local files, choose a target directory (e.g. `/`, `/fonts`), auto-create missing parent directories, show per-file progress and errors.
- Resource bundle upload: accept an `infinitime-resources-*.zip`, read `resources.json`, upload each resource to its declared path, delete files listed in `obsolete_files`, and report per-entry results.
- Out of scope for this change: directory browsing/deletion/rename/download, DFU firmware flashing, Firefox/Safari support.

## Capabilities

### New Capabilities

- `ble-fs-client`: Web Bluetooth connection to InfiniTime, BLE FS service discovery, request/response framing (write commands `0x20`/`0x22`/`0x30`/`0x40`, notifications `0x21`), chunk-size fallback, error mapping, disconnect handling, browser/secure-context gating.
- `file-upload`: Uploading arbitrary local files to a watch filesystem path with parent-directory creation, pacing/progress, and per-file error reporting.
- `resource-bundle-upload`: Applying an InfiniTime resource zip (parse `resources.json`, upload resources to their paths, delete obsolete files, report results).

### Modified Capabilities

(none — no existing specs in this project)

## Impact

- New files at repo root: `index.html`, `src/protocol.js`, `src/ble-fs.js`, `src/app.js`, `src/style.css`, plus Node-run unit tests for the pure protocol module.
- Runtime dependencies: none (browser Web Bluetooth API only); dev/test: Node built-in test runner.
- Affects only the local machine: requires Chrome 159 on macOS 15.7 and InfiniTime `Settings > Firmware & files` enabled (or "Till reboot") on the watch.
