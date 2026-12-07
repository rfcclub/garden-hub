## Why

The installer could leave a truncated plist behind after a failed write, two runs could interleave, and the absence check depended on one exact `launchctl` string.

## What Changes

- Replace the plist by writing a complete, synced temporary file beside it and renaming it into place. The destination is never opened for writing.
- Serialise `install` and `uninstall` with a kernel advisory lock released when the holder and its children close all inherited descriptors.
- Recognise an absent job by status 113 with a message that names this label and this gui domain, regardless of the surrounding wording.
- Keep a private preimage only for a failed bootstrap, where it is still the only way back.

## Capabilities

### Modified Capabilities

- `service-atomic-replace-37`: atomic replacement, advisory mutual exclusion, and wording-independent absence detection for the dashboard service helper.

## Impact

`tools/service/ghub-service.sh`, its test file, and the README. No plist content change, no new dependency, no live installation.
