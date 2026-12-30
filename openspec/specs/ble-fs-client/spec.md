# ble-fs-client Specification

## Purpose

Connect a desktop Chrome page to a PineTime running InfiniTime over Web Bluetooth and speak the InfiniTime BLE FS protocol to create, write, and delete files on the watch's external flash filesystem.

## Requirements

### Requirement: Browser compatibility gate
The app SHALL detect Web Bluetooth availability and secure context at load, and MUST explain when the browser cannot connect rather than offering a failing Connect action.

#### Scenario: Unsupported browser
- **WHEN** the page is opened in Firefox or Safari where `navigator.bluetooth` is undefined
- **THEN** the page displays a notice that Chrome or Edge is required, and the Connect control is disabled or hidden

#### Scenario: Insecure context
- **WHEN** the page is opened over plain HTTP from a non-localhost origin
- **THEN** the page displays a notice that Web Bluetooth requires HTTPS or localhost

#### Scenario: Supported browser
- **WHEN** the page is opened in desktop Chrome on `http://localhost`
- **THEN** the Connect control is enabled

### Requirement: Device selection and service discovery
The app SHALL connect to an InfiniTime watch through a user-initiated device chooser filtering advertised name prefix "InfiniTime", request access to BLE FS service `0xFEBB` and Device Information service `0x180A`, and read the FS protocol version and device info after connecting.

#### Scenario: Successful connection
- **WHEN** the user clicks Connect and selects a PineTime advertising as "InfiniTime"
- **THEN** the app connects GATT, reads the FS version characteristic (`adaf0100-4669-6c65-5472-616e73666572`, unsigned 16-bit little-endian), reads model (`0x2A28`) and firmware (`0x2A26`) from `0x180A`, enables notifications on the transfer characteristic (`adaf0200-4669-6c65-5472-616e73666572`), and shows connected state with device name, firmware, and FS version

#### Scenario: Chooser cancelled
- **WHEN** the user dismisses the browser's device chooser
- **THEN** the app remains disconnected without crashing and shows that no device was selected

### Requirement: Watch-side file access prerequisite
When the BLE FS service is missing or the watch rejects FS access as unauthorized, the app SHALL tell the user how to enable file access on the watch.

#### Scenario: Service absent
- **WHEN** the connected device exposes no `0xFEBB` service
- **THEN** the app reports that BLE FS is unavailable and does not offer upload controls

#### Scenario: Access denied
- **WHEN** a write to the transfer characteristic fails with insufficient authorization
- **THEN** the app reports that the user must enable "Settings > Firmware & files" on the watch

### Requirement: Serialized request-response framing
The app SHALL send at most one BLE FS command at a time and MUST wait for the matching notification response before sending the next command.

#### Scenario: Header then paced data
- **WHEN** an upload starts
- **THEN** the app writes a `0x20` header packet and waits for a `0x21` notification before sending any `0x22` data packet

#### Scenario: Unexpected notification
- **WHEN** a notification arrives whose command byte does not match the pending command
- **THEN** the app does not resolve the pending request with it and reports the mismatch

### Requirement: Adaptive chunk sizing
The app SHALL pace each `0x22` data chunk between 12 and 172 bytes total, starting with 160 data bytes so each packet fits a single ATT write at the macOS Chrome MTU (185), and MUST reduce chunk size on write failure and retry from the last acknowledged offset.

#### Scenario: Large write accepted
- **WHEN** the watch accepts a 172-byte `0x22` packet
- **THEN** subsequent chunks keep using 160 data bytes

#### Scenario: Write fails at current chunk size
- **WHEN** the browser rejects a `0x22` write of the current size with a GATT error
- **THEN** the app halves the data chunk size, resends that chunk from the same offset, and continues the file

#### Scenario: Minimum chunk reached
- **WHEN** a `0x22` write still fails at 8 data bytes
- **THEN** the app aborts the transfer with a clear error and leaves the connection usable

### Requirement: Protocol status handling
The app SHALL treat status `0x01` as success for directory and delete responses. For `0x21` write responses the app MUST treat any non-negative status as success and any negative status as a readable LittleFS error, because InfiniTime 1.16.1 leaves the write status byte uninitialized on success.

#### Scenario: Success status
- **WHEN** a `0x41` or `0x31` notification carries status `0x01`
- **THEN** the app treats the command as successful

#### Scenario: Uninitialized write status from InfiniTime 1.16.1
- **WHEN** a `0x21` write notification carries status `0x00` (or another non-negative value other than `0x01`)
- **THEN** the app treats the write as successful, logs a one-time warning about the firmware quirk, and continues the file

#### Scenario: LittleFS error status
- **WHEN** a notification carries a negative status such as `-2` (no entry) or `-28` (no space)
- **THEN** the app aborts the current operation and displays the mapped human-readable reason with the raw code, or the raw numeric code when unmapped

#### Scenario: Unknown non-negative mkdir or delete status
- **WHEN** a `0x41` or `0x31` notification carries a status other than `0x01` and not a mapped LittleFS code
- **THEN** the app reports the raw numeric code without treating it as success

### Requirement: Filesystem mutation commands
The app SHALL expose BLE FS directory creation and file deletion to its upload flows, treating status `0x01` as success and an already-existing directory as an idempotent success for directory creation.

#### Scenario: Create directory
- **WHEN** the app sends a `0x40` make-directory command for `/fonts` and receives status `0x01`
- **THEN** the directory is considered ready

#### Scenario: Directory already exists
- **WHEN** the `0x40` command returns LittleFS "exists" (`-17`)
- **THEN** the app treats directory creation as successful

#### Scenario: Delete file
- **WHEN** the app sends a `0x30` delete command for `/example.bin` and receives status `0x01`
- **THEN** the file is considered deleted

### Requirement: Disconnect handling
The app SHALL handle the watch disconnecting at any time by aborting in-flight work and returning to a reconnectable state.

#### Scenario: Disconnect during upload
- **WHEN** the watch disconnects mid-transfer
- **THEN** the in-flight upload stops, the app reports the interruption, and the Connect control becomes available again

#### Scenario: Disconnect while idle
- **WHEN** the watch disconnects while connected but idle
- **THEN** the app clears connected state and offers Connect again
