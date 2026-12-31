// The decision rules of chat attachments (#336): the size and count limits, the
// order a full quota evicts in, how long a file lives, and the bind-once rule.
// ghub-attachments.mjs imports these functions, so the code gdp-wired proves is
// the code that runs (Node 24+ strips the types).
//
// Every flag argument: >= 1 means true. result: 1 = yes, 0 = no, except where a
// law names a count or a size.

// attachmentAdmit: may a file join a message?
//   size:      bytes of the file.
//   maxSize:   most bytes one file may have.
//   count:     files the message already holds.
//   maxCount:  most files one message may hold.
//   typeOk:    1 = the file's own bytes show an allowed type.
//   result:    1 = admit, 0 = refuse.
// gdp: law size_is_capped: result == 0 || size <= maxSize
// gdp: law count_is_capped: result == 0 || count < maxCount
// gdp: law type_is_required: result == 0 || typeOk >= 1
// gdp: law a_fitting_file_is_admitted: size > maxSize || count >= maxCount || typeOk < 1 || size < 1 || result == 1
export function attachmentAdmit(size: number, maxSize: number, count: number, maxCount: number, typeOk: number): number {
  if (typeOk < 1) return 0
  if (size < 1) return 0
  if (size > maxSize) return 0
  if (count >= maxCount) return 0
  return 1
}

// quotaToFree: bytes the store must remove before it can take a new file.
//   total: bytes the store holds now.
//   added: bytes of the new file.
//   quota: most bytes the store may hold.
//   result: bytes to remove (0 when the file already fits).
// gdp: law never_negative: result >= 0
// gdp: law fits_after_freeing: total + added <= quota || result >= total + added - quota
// gdp: law frees_nothing_when_it_fits: total + added > quota || result == 0
// gdp: law frees_no_more_than_needed: total + added <= quota || result <= total + added - quota
export function quotaToFree(total: number, added: number, quota: number): number {
  if (total + added <= quota) return 0
  return total + added - quota
}

// evictFirst: which of two files a full quota removes first?
//   createdA, createdB: when each file was stored (a bigger number is newer).
//   result: 0 = remove A first, 1 = remove B first.
// gdp: law older_goes_first_a: result == 1 || createdA <= createdB
// gdp: law older_goes_first_b: result == 0 || createdB < createdA
export function evictFirst(createdA: number, createdB: number): number {
  if (createdA <= createdB) return 0
  return 1
}

// attachmentExpired: has a file outlived its time?
//   age:          seconds since the file was stored.
//   bound:        1 = a message already holds the file.
//   retention:    seconds a file attached to a message lives.
//   unattachedTtl: seconds a file no message holds lives.
//   result:       1 = expired, 0 = still live.
// gdp: law unattached_uses_short_life: bound >= 1 || age < unattachedTtl || result == 1
// gdp: law unattached_live_within_short_life: bound >= 1 || age >= unattachedTtl || result == 0
// gdp: law bound_uses_retention: bound < 1 || age < retention || result == 1
// gdp: law bound_live_within_retention: bound < 1 || age >= retention || result == 0
export function attachmentExpired(age: number, bound: number, retention: number, unattachedTtl: number): number {
  if (bound >= 1) {
    if (age >= retention) return 1
    return 0
  }
  if (age >= unattachedTtl) return 1
  return 0
}

// attachmentBindable: may a message take this file id?
//   boundCount: messages that already hold the id.
//   result:     1 = bind, 0 = refuse.
// gdp: law bind_once: result == 0 || boundCount < 1
// gdp: law first_bind_succeeds: boundCount >= 1 || result == 1
export function attachmentBindable(boundCount: number): number {
  if (boundCount >= 1) return 0
  return 1
}

// inboundBind: may an inbound mesh message take a file id it references?
//   heldByOther: messages other than this one that already hold the id.
//   heldBySame:  1 = this very message already holds the id (taken in again).
//   result:      1 = bind now, 0 = leave the file as it is.
// gdp: law inbound_binds_once: result == 0 || heldByOther < 1
// gdp: law inbound_replay_changes_nothing: result == 0 || heldBySame < 1
// gdp: law free_file_binds_inbound: heldByOther >= 1 || heldBySame >= 1 || result == 1
export function inboundBind(heldByOther: number, heldBySame: number): number {
  if (heldByOther >= 1) return 0
  if (heldBySame >= 1) return 0
  return 1
}
