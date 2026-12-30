# file-upload Specification

## Purpose

Let a user pick local files in the browser and upload them to a chosen directory on the PineTime's filesystem, with progress and per-file error reporting.

## Requirements

### Requirement: File selection and target directory
The app SHALL let the user choose one or more local files and specify a destination directory on the watch, defaulting to the filesystem root.

#### Scenario: Multiple files chosen
- **WHEN** the user selects three files and leaves the target directory as `/`
- **THEN** the app lists the three files for upload, each targeted at `/<fileName>`

#### Scenario: Nested target directory
- **WHEN** the user sets the target directory to `/fonts` and selects `teko.bin`
- **THEN** the upload targets `/fonts/teko.bin`

### Requirement: Parent directory creation
Before writing a file, the app SHALL ensure every parent directory of the destination path exists, creating missing directories in order.

#### Scenario: Parent directories missing
- **WHEN** the user uploads to `/fonts` and `/fonts` does not exist on the watch
- **THEN** the app creates `/fonts` before sending the first file packet

#### Scenario: Parent directory exists
- **WHEN** `/fonts` already exists on the watch
- **THEN** the app proceeds with the upload without failing on the existing directory

### Requirement: Upload progress and completion
The app SHALL display progress for each file during upload and MUST mark a file complete only after the watch has acknowledged the last data chunk.

#### Scenario: Progress reported
- **WHEN** a file is uploading
- **THEN** the app shows bytes sent against total bytes for the active file and the overall batch state

#### Scenario: File completed
- **WHEN** the last `0x22` chunk is acknowledged with success
- **THEN** the app marks that file complete and starts the next selected file

### Requirement: Upload failure reporting
The app SHALL stop on the first failed file, report the failure reason, and MUST keep the remaining batch state visible so the user can see what was and was not uploaded.

#### Scenario: Watch runs out of space
- **WHEN** the watch returns a no-space status during a file
- **THEN** the app stops the upload, reports that the watch filesystem is full, and marks that file failed and later files not started

#### Scenario: Upload error mid-file
- **WHEN** a write fails while uploading the second file of a batch
- **THEN** the app reports which file and offset failed and leaves the first file marked complete

### Requirement: Connection required
The app SHALL prevent starting an upload unless a watch is connected with an active BLE FS session.

#### Scenario: Not connected
- **WHEN** no watch is connected and the user attempts to upload
- **THEN** the app keeps the upload control disabled or refuses the action with a connect-first message
