# Rotation

## 1. Atomic replacement regression
- [x] In tools/ghub-log-tail.test.mjs create two equal-length synthetic HEARTBEAT records with different instance IDs. Set both mtimes via utimesSync. Warm the source, rename the second file over the first and assert that the next projected ID differs from the original and equals the fresh source result.
- [x] RED — node --test --test-name-pattern ROT-216 tools/ghub-log-tail.test.mjs returns the stale session ID on the base.

## 2. Cache invalidation
- [x] In tools/ghub-log.mjs store dev and ino from bigint lstat on both the empty and parsed entries. Select the previous entry only when previous?.dev === dev && previous.ino === ino. Preserve O_NOFOLLOW and the global byte budget.

## 3. Verification
- [x] GREEN — run node --test tools/ghub-log*.test.mjs tools/ghub-*session*.test.mjs and orca verify log-rotation-216. Verify a warm reader returns the replacement session on the next read with unchanged size and mtime.
