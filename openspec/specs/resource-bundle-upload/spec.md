# resource-bundle-upload Specification

## Purpose

Apply an official InfiniTime resource package (such as `infinitime-resources-1.16.1.zip`) to the watch from the browser: upload each declared font/image file to its filesystem path and delete obsolete files, so watchfaces and apps have their external resources without a native companion app.

## Requirements

### Requirement: Resource zip selection and validation
The app SHALL accept a user-selected InfiniTime resource zip and MUST validate that it contains a parseable `resources.json` with a `resources` array before starting any watch operation.

#### Scenario: Valid resource zip
- **WHEN** the user selects `infinitime-resources-1.16.1.zip` containing `resources.json`, fonts, and images
- **THEN** the app parses `resources.json`, lists every resource entry with its source file and destination path, and offers to apply the bundle

#### Scenario: Missing manifest
- **WHEN** the selected zip has no `resources.json` entry
- **THEN** the app rejects the zip with a clear message and sends nothing to the watch

#### Scenario: Missing package file
- **WHEN** `resources.json` lists a filename that is not present in the zip
- **THEN** the app reports that malformed bundle and offers no upload for it

### Requirement: Bundle application plan
The app SHALL present the bundle contents before applying: each resource file to upload with its destination path, and each obsolete file to delete with its path and `since` version.

#### Scenario: Preview shows entries
- **WHEN** `resources.json` declares 8 resources and 1 obsolete file
- **THEN** the preview shows 8 upload entries and 1 deletion entry before the user confirms

#### Scenario: Obsolete list empty
- **WHEN** `obsolete_files` is absent or empty
- **THEN** the preview shows no deletions and applying proceeds with uploads only

### Requirement: Apply bundle to watch
On user confirmation, the app SHALL upload each declared resource file to its exact declared path (creating parent directories) and then delete each obsolete file, reporting the outcome per entry.

#### Scenario: Resource uploaded
- **WHEN** the user confirms applying a bundle with resource `navigation0.bin` at `/images/navigation0.bin`
- **THEN** the app creates `/images` if needed and uploads the zip entry contents to `/images/navigation0.bin`

#### Scenario: Obsolete file deleted
- **WHEN** the bundle lists obsolete path `/example-of-obsolete-file.bin`
- **THEN** the app sends a delete command for that path and marks the entry deleted or not-present

#### Scenario: Obsolete file absent on watch
- **WHEN** deleting an obsolete file returns "no entry" (`-2`)
- **THEN** the app treats the entry as already gone and continues

#### Scenario: Failure part-way through
- **WHEN** an upload or deletion fails mid-bundle
- **THEN** the app stops, marks the failed entry with its reason, leaves completed entries marked done, and does not silently claim success

### Requirement: Manifest not written to watch
The app MUST NOT upload `resources.json` itself to the watch filesystem.

#### Scenario: Manifest excluded
- **WHEN** the bundle is applied
- **THEN** only the files listed in `resources` are written, and no `/resources.json` file is created on the watch
