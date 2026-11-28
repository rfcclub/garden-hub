# Design: drop wake hints

## Architecture

Keep the existing store and wake modes. `resolveWakeAdapter` gains an optional drop-directory argument and selects `drop` in auto mode only after the existing explicit capability and known-client rules. The server can negotiate the drop path without claiming an on-wire capability. A drop publisher belongs to one server connection, receives the store inbox and a bounded diagnostic callback, and is enabled only after the store root, messages directory, and configured drop directory are validated and the watcher is armed at `notifications/initialized`.

Validate canonical store/drop paths, owner and private directory permissions; reject the drop path when it is a symlink, missing, or inside the canonical store root. Bind the drop and watched messages directories' device/inode and recheck their identity and access before each scan/install. The watcher-directory check does not establish the store's identity or generation. A failed validation, inability to arm or runtime error from the messages watcher closes/disables the drop connection; it cannot rebind through a later acknowledgement or callback. A fresh server connection makes a fresh attempt. Existing non-drop modes keep their current lifecycle.

## File protocol

Derive the tag as SHA-256 of the canonical root string. Filter each message with the existing envelope validator. For a final `ghub-wake.<tag>.<recipient>.<uuid>.json`, create a same-directory `ghub-wake.tmp.<tag>.<recipient>.<random-uuid>.tmp` with exclusive/no-follow open and mode 0600, retain the fd, write the minimal JSON, fsync, and link to the final name. On final EEXIST validate via lstat and parsed envelope; do not remove or replace it. On unsupported link or other fatal filesystem failure disable the connection. In finally, compare fstat(fd) to lstat(temp) before unlink; after an open failure never unlink. A remaining same-UID swap between comparison and unlink is outside the threat model. A cleanup error is reported once and can leave a temp.

Count only names matching this tag and recipient and a valid final-name shape before each new install; stop at a documented threshold of 1,000. Count-then-link is not atomic and makes no bound on concurrent overshoot. Never delete finals, mailbox data or foreign entries, and do not claim a tag verifies a store generation. Calls use Node built-ins only.

## Test strategy

Add deterministic Vitest cases under `tests/common-mcp-channel-wake/specs/` with temporary private directories and an injected watcher. Use controlled filesystem-operation injection where needed to test EEXIST and descriptor identity without timing assumptions. Prove real RED for each behavior before code. Test T1/T2/T3, idempotence, unrelated messages, allowed recipients, directory validation, no mkdir, watcher arm/runtime failure, fresh connection recovery, hard-link refusal, collision ladder, two producers, temp EEXIST, rename-aside replacement, cleanup failure and threshold. Run existing wake suite, Node suite, build/syntax checks, Orca verify and both gates; record any verification limitations. No live service restart or cross-host receiver is part of this work.
