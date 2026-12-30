# PineTime Web Uploader & Sensors

A static browser app (no build step) for a PineTime running **InfiniTime**, talking to the watch over **Web Bluetooth** (Chrome / Edge on desktop; Firefox and Safari do not support Web Bluetooth). It has two tabs:

- **Assets** — upload arbitrary files to the watch filesystem using the BLE FS protocol (service `0xFEBB`), apply an official `infinitime-resources-*.zip` bundle (`resources.json` files + `obsolete_files` cleanup), and verify the watch's copy byte-for-byte.
- **Sensors** — live motion (X/Y/Z raw + g), step count, battery, heart rate, a rolling motion plot, and motion capture exported as CSV.

## Run it

From the repository root:

```sh
python3 -m http.server 8080 --bind 127.0.0.1
```

Then open **http://127.0.0.1:8080/** in Chrome or Edge.
`localhost` counts as a secure context, which Web Bluetooth requires (plain HTTP from another host will not work).

### Watch setup

- **Assets tab:** on the watch enable **Settings → Firmware & files → Enabled** (or **Till reboot**). Otherwise the BLE FS service rejects access with an authorization error.
- **Sensors tab:** nothing to enable. Heart rate only streams while the watch is measuring — open the **Heart rate** app or enable **Settings → Heart rate** background measurement.

## Using it

### Assets

1. **Connect** and pick the watch (advertised name `InfiniTime`).
2. **Upload files:** choose a target directory (default `/`), pick files, Upload. Parent directories are created automatically; progress and errors are shown per file and the batch stops on the first failure.
3. **InfiniTime resources:** choose an `infinitime-resources-x.y.z.zip`. The preview lists every file → path and obsolete deletion from `resources.json` (`resources.json` itself is never written to the watch). **Apply resources** uploads files then deletes obsolete paths (missing obsolete files are treated as already gone).
4. **Verify resources** reads each uploaded file back over BLE FS and compares it byte-for-byte with the zip, reporting the first differing offset or a size mismatch.

### Sensors

Live X/Y/Z (raw int16 and g, 1/1024 g units), step count, battery % and heart rate, plus a rolling plot of the last ~300 samples. **Start capture** records timestamped motion samples while you move the watch; **Download CSV** exports `time_ms,x_raw,y_raw,z_raw,x_g,y_g,z_g`. A heart-rate hint appears until the watch starts measuring.

## Notes and firmware quirks

- **BLE FS writes** use 160 data bytes per chunk (172-byte packet), keeping every write inside one ATT write at the MTU macOS Chrome negotiates with InfiniTime (185). Larger packets trigger Chrome's write-long path, which InfiniTime 1.16.1 corrupts past the first fragment.
- **Status bytes:** success is `0x01` for mkdir/delete; InfiniTime 1.16.1 leaves the `0x21` write-response status uninitialized on success, so only negative LittleFS error codes are treated as failures there.
- **Motion** is sampled by the watch every 100 ms (~10 Hz) and notified only when X/Y/Z changes. Still periods produce no notifications, so plots may look flat at rest.
- The watch has an accelerometer only (no gyroscope or magnetometer).

## Project layout

```text
index.html            single page, Assets + Sensors tabs
src/protocol.js       BLE FS packet codec, LittleFS error map, path validation
src/zip.js            minimal ZIP reader + resources.json manifest validation
src/ble-fs.js         Web Bluetooth connection, serialized command queue, adaptive chunk writes, read-back
src/flows.js          upload batch flow, resource bundle apply, verification
src/sensors.js        sensor parsers, capture buffer, ring buffer, CSV
src/sensors-ble.js    Motion / Heart Rate / Battery subscriptions (SensorMonitor)
src/plot.js           rolling motion plot on canvas
src/app.js            UI wiring
test/                 node --test suites using a fake watch transport (no hardware needed)
openspec/             specs + archived change records
```

## Tests

```sh
npm test          # or: node --test test/
```

Covers the protocol codec, ZIP/manifest reader, BLE FS client and upload/verify flows against a fake watch, sensor parsers/capture/CSV, and the motion plot.
