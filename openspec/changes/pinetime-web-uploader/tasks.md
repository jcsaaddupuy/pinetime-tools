# Tasks

## 1. Scaffold and app shell

- [x] 1.1 Create `index.html`, `src/style.css`, `src/app.js` with Connect, Generic upload, and Resource bundle panels plus a shared log area; verify the page loads from `python3 -m http.server 8080` in Chrome at `http://localhost:8080`
- [x] 1.2 Implement the browser compatibility gate (`navigator.bluetooth` presence + secure context) that disables Connect and shows the Chrome/Edge or HTTPS notice; verify by opening the page in Firefox (notice shown) and Chrome on localhost (Connect enabled)

## 2. BLE FS protocol codec

- [x] 2.1 Implement `src/protocol.js`: little-endian encoders for `0x20` write header, `0x22` write data, `0x30` delete, `0x40` mkdir, plus `0x21` response parser, status/success check (`0x01`), LittleFS error message map, and path validation (leading `/`, no `..`, UTF-8 <= 255 bytes); verify with `node --test` covering byte-exact fixtures for each packet and parser
- [x] 2.2 Add tests for protocol edge cases: empty file, path length boundary (255/256), signed negative status parsing, unknown status code, freespace zero; verify tests pass under `node --test`

## 3. Zip and manifest reading

- [x] 3.1 Implement `src/zip.js`: read End of Central Directory, parse central directory entries, extract stored (method 0) and deflate (method 8 via `DecompressionStream('deflate-raw')`) entries, reject other methods and ZIP64 with explicit errors; verify with `node --test` against an in-test zip fixture containing both methods
- [x] 3.2 Implement `parseResourceManifest(bytes)` validating `resources[].filename`/`path` and `obsolete_files[].path`/`since`, reporting missing zip entries and missing `resources.json`; verify tests cover valid manifest, missing manifest, missing package file, and empty obsolete list

## 4. BLE FS client

- [x] 4.1 Implement `src/ble-fs.js` connection flow: `requestDevice` filter namePrefix "InfiniTime" with optional services `0xFEBB` and `0x180A`, GATT connect, version read (`adaf0100` u16 LE), model/firmware reads (`0x2A28`/`0x2A26`), notification subscription on `adaf0200`, and `gattserverdisconnected` handling; verify against a fake characteristic transport in `node --test` and manually in Chrome against the watch
- [x] 4.2 Implement the serialized command queue and notification dispatcher: one pending request at a time, command-byte matching, 5 s timeout, mismatch and short-notification reporting; verify with fake-transport tests for in-order responses, unexpected command byte, timeout, and disconnect mid-request
- [x] 4.3 Implement file transfer: `0x20` header then `0x22` chunk loop with locally tracked offset, chunk-size start 240 and halving fallback to 8 bytes on write rejection, freespace-zero abort, and status error propagation; verify with fake-transport tests (success, one halving fallback, floor failure, no-space status)
- [x] 4.4 Implement `ensureDir` (idempotent on "`-17` exists") and `deleteFile` (treats "`-2`" as absent-report) helpers; verify with fake-transport tests for create, already-exists, delete success, delete missing
- [x] 4.5 Map authorization failures (FS service missing, insufficient authorization) to the watch-setting hint "Settings > Firmware & files"; verify with fake-transport tests and by disabling the setting on the watch if available

## 5. Generic file upload flow

- [x] 5.1 Wire file picker, target-directory input (default `/`), file list, and progress UI in `src/app.js`, uploading files through the BLE FS client with parent directory creation; verify with a fake transport integration test and a manual upload of a small file to `/` on the watch
- [x] 5.2 Implement per-file completion and first-failure stop behavior with batch state retained in the UI; verify with fake-transport tests for multi-file success and mid-batch failure

## 6. Resource bundle flow

- [x] 6.1 Wire zip picker and preview in `src/app.js`: list each resource (filename -> path) and each obsolete file (path, since), disabling Apply on invalid bundles; verify preview against `~/Downloads/infinitime-resources-1.16.1.zip` (8 resources, 1 obsolete entry)
- [x] 6.2 Implement Apply: upload each resource in manifest order to its declared path (parent dirs created), then delete obsolete files, never uploading `resources.json`, stopping on first failure with per-entry status; verify with fake-transport tests covering full apply, obsolete missing (`-2`) as OK, mid-bundle failure, and manifest exclusion

## 7. End-to-end verification on the watch

- [ ] 7.1 Manual check: enable `Settings > Firmware & files` on the watch, connect from Chrome, apply `infinitime-resources-1.16.1.zip`, and verify the log reports 8 resources done and the obsolete entry handled without errors
- [ ] 7.2 Manual check: after applying resources, confirm watchfaces using external fonts/images still render correctly on the watch, then upload and verify one arbitrary file via the generic upload panel
