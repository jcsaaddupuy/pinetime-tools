# Design

## Context

See proposal.md - Why. The repo is empty; the app is greenfield. Target environment confirmed on this machine: macOS 15.7.9, Chrome 159 (Web Bluetooth available without flags), InfiniTime on PineTime exposing the BLE FS service. Protocol facts come from `InfiniTime/doc/BLEFS.md`, `src/components/ble/FSService.{h,cpp}`, and `doc/ExternalResources.md`; the user's sample bundle `~/Downloads/infinitime-resources-1.16.1.zip` has 8 stored `.bin` entries plus `resources.json` declaring `resources[]` (filename -> absolute watch path) and `obsolete_files[]` (path, since).

Relevant wire details:
- Service `0xFEBB`; version char `adaf0100-4669-6c65-5472-616e73666572` (u16 LE, currently 4); transfer char `adaf0200-4669-6c65-5472-616e73666572` (write + notify). All multi-byte fields little-endian.
- Fixed header sizes: `0x20` write header 20 B + path; `0x22` write data 12 B + data; `0x30` delete 4 B + path; `0x40` mkdir 16 B + path. Path is UTF-8, not null-terminated, max 255 bytes (watch rejects > 256 incl. terminator).
- `0x21` WriteResponse is exactly 20 bytes packed: cmd(1), status(1), pad(2), offset(4), mtime(8), freespace(4) — fits a default 20-byte ATT notification payload.
- Success status is `0x01` (not `0x00`); errors are signed int8 LittleFS codes (`-2` no entry, `-17` exists, `-28` no space, ...). Quirk: InfiniTime 1.16.1 leaves the `0x21` status byte uninitialized on write success (notably `0x00` for `0x22` data packets; fixed upstream later), so `0x21` responses are treated as failures only when status is negative, with a one-time log warning for non-`0x01` success.
- In `0x21`, `offset` echoes the chunk's **start** offset, not the new write position; `freespace` = min(fs free, totalSize - chunkStartOffset). The client must track its own next offset.
- Watch prefers ATT MTU 256 (NimBLE `BLE_ATT_PREFERRED_MTU`), so 253-byte writes are possible; Chrome negotiates MTU per platform and exposes no MTU value to JS.
- Watch side gate: `Settings > Firmware & files` must be Enabled/Till reboot, else FS service returns insufficient authorization.

## Goals / Non-Goals

**Goals:**
- Zero-build static site runnable from `python3 -m http.server` on localhost in Chrome/Edge.
- One BLE FS engine (`ble-fs.js`) reused by generic file upload and resource bundle apply.
- Resilient pacing: serialized commands, adaptive chunk size, explicit error mapping.
- Pure protocol codec module testable in Node without a watch.

**Non-Goals:**
- Directory listing/read/download/move (list responses are >20 B and reopen MTU truncation issues).
- DFU firmware flashing.
- Firefox/Safari/iOS support or a native bridge.
- Persisting device permissions or state across page loads.

## Decisions

### D1. Static, dependency-free vanilla ES modules
`index.html` + `src/protocol.js`, `src/ble-fs.js`, `src/flows.js`, `src/zip.js`, `src/app.js`, `src/style.css`, plus a minimal `package.json` (`type: module`, `npm test`). No framework, no bundler. Rationale: only two flows, no build maintenance; localhost satisfies the secure-context requirement. Alternative: Vite+TS — better typing but adds toolchain for a personal utility; rejected.

### D2. Single operation queue over the transfer characteristic
All GATT writes go through one async queue: write characteristic value -> await a `characteristicvaluechanged` notification -> match command byte -> resolve. Only one command in flight, and a command resolves only once both the GATT write promise has settled and the notification has arrived (Chrome can deliver the notification first; proceeding on the notification alone triggers "GATT operation already in progress"). Rationale: watch handles one FS state at a time and Web Bluetooth operations conflict if parallelized. Implementation: promise-per-request with a notification dispatcher; timeout (e.g. 5 s) rejects the pending request.

### D3. Write pacing and chunk adaptation
Start each `0x22` chunk at 160 data bytes (172 total), keeping every packet inside one ATT write at the ATT MTU 185 macOS Chrome negotiates (payload 182). Larger packets make Chrome use write-long (prepare writes of MTU-5 = 180 bytes); InfiniTime 1.16.1 mishandles the reassembly and corrupts file bytes past the first fragment (observed: first mismatch at file offset 168 = 180 - 12-byte header, verified via read-back). Track `sent` offset locally; build `0x22` with `offset = sent`, `len = chunk.length`, data; after `0x21` with status `0x01`, set `sent += chunk.length`. On GATT write rejection, halve chunk size down to 8 data bytes (20-byte packet) and retry the same offset; below that, fail. No probing phase (saves a round trip; macOS Chrome negotiates a large MTU so the fallback rarely triggers). Alternative: probe MTU by test write to the version characteristic — rejected as fragile and needs writable char.

### D4. Status and error mapping
A shared `lfsErrorMessage(code)` maps common LittleFS codes to text. `ensureDir` treats `-17` as success; `deleteFile` treats `-2` as success only in the resource flow's obsolete-deletion step. Freespace `0` with bytes remaining aborts with "watch filesystem full".

### D5. Browser-side zip reading without a library
Minimal `zip.js` reader: locate End of Central Directory, read central directory entries (name, compression method, compressed/uncompressed size, local header offset), slice local header + data. Support method 0 (stored) and method 8 (deflate) using `DecompressionStream('deflate-raw')` (Chrome 103+). Reject other methods and ZIP64 with a clear message. Rationale: the official bundle uses stored entries; no dependency needed. Alternative: vendor `fflate` — acceptable fallback if a future bundle breaks the minimal reader, but not needed now.

### D6. Resource bundle flow
`resources` entries are uploaded in manifest order to their declared paths with parent mkdir; `resources.json` itself is never uploaded (watch does not read it; confirmed in `doc/ExternalResources.md` and firmware source). Obsolete files are deleted after uploads succeed. On any failure, stop, mark entry failed with reason, keep completed entries. Paths are validated: must start with `/`, no `..`, UTF-8 length <= 255 bytes.

### D7. UI structure
Single page with three panels and a shared log: (1) Connect/device info + watch settings reminder; (2) generic file upload (file picker, target dir input default `/`, progress list); (3) resource bundle (zip picker, preview table, Apply button, per-entry status). Browser gate message replaces Connect when `navigator.bluetooth` missing or insecure context. No routing, no state library.

### D8. Tests
`node --test` (`npm test`) over `src/protocol.js` (header/chunk encoding, 0x21 parsing, LittleFS error mapping, path validation), `src/zip.js` (in-test zip fixtures with stored and deflated entries), and `src/ble-fs.js` + `src/flows.js` against a fake watch transport in `test/fake-watch.js`. Real transfer is verified manually against the watch. Rationale: BLE cannot be automated here; protocol correctness is the risky part and is pure.

## Risks / Trade-offs

- **MTU variance / write failure on some Chrome builds** -> adaptive chunk fallback (D3), floor 8 bytes, clear error.
- **Notification size**: 0x21 fits 20 B, but if a platform delivers truncated notifications, detect short payloads and report browser incompatibility instead of misparsing.
- **Watch disconnects mid-upload** -> abort in-flight request, surface error, allow reconnect; files may be partially written (no resume; re-upload recommended).
- **User forgets watch-side setting** -> pre-flight read of FS version fails or writes get insufficient-auth; show "Settings > Firmware & files" hint.
- **LittleFS path/name limits** -> validate path early; surface raw watch error otherwise.
- **Resource zip format drift** -> validation rejects unknown manifest shape or unsupported zip compression with explicit messages.
- **Chrome chooser requires user gesture** -> Connect must be a direct click handler; no auto-connect.
- **macOS Chrome Bluetooth permission** -> user must allow Bluetooth for Chrome when prompted; failure message names this.

## Migration Plan

Greenfield: add static files and tests, serve locally, verify on the watch. Rollback = delete files; no data migration.

## Open Questions

None blocking. Optional later: directory listing UI, chunk-size override control, resume of partial uploads.
