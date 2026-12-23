# PineTime Web Uploader

A static web app (no build step) for desktop Chrome that talks to a PineTime running InfiniTime:

- **Assets tab** — upload arbitrary files to the watch filesystem (BLE FS protocol over Web Bluetooth: service `0xFEBB`), apply an `infinitime-resources-*.zip` bundle (`resources.json` + files, plus deleting `obsolete_files`), and verify the watch's copy byte-for-byte.
- **Sensors tab** — live motion (X/Y/Z), steps, battery and heart rate, a rolling motion plot, and motion capture to CSV.

## Run it

From this folder:

```sh
python3 -m http.server 8080 --bind 127.0.0.1
```

then open `http://127.0.0.1:8080/` in **Chrome** (Web Bluetooth: Chrome or Edge; Firefox/Safari do not support it).
On the watch: Settings → Firmware & files → Enabled (or Till reboot).

## Tests

```sh
node --test test/
```

Covers the BLE FS protocol codec, the ZIP/manifest reader, the BLE FS client against a fake watch, the upload flows,
the sensor parsers, the capture buffer/CSV and the motion plot.
