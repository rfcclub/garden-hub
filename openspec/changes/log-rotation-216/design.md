# File identity

Store device and inode from bigint lstat in both cache entry shapes. On mismatch treat the file as uncached before the fast path and append probe. Keep the bounded read and no-follow checks. This does not detect in-place rewrites with preserved metadata. Compare a warmed source against a fresh one on synthetic logs.
