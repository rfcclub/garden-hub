// Pure cross-process lock state rules for shared Mesh mail state (#256).
// ghub-dashboard-mail.mjs imports these functions so gdp-wired proves the exact
// code that runs (Node 24+ strips the types).
//
// Every flag argument: >= 1 means true.
// decideLockAcquisition return:
//   0 = acquire (lock file absent)
//   1 = wait (live holder in another process, or unreadable lock within grace)
//   2 = reclaim_stale (confirmed dead holder PID, or unreadable past grace)
//   3 = refuse_reentrant (same process already holds lock in-flight)
//
// gdp: law absent_acquires: lockExists >= 1 || result == 0
// gdp: law same_process_refused: lockExists < 1 || sameProcess < 1 || result == 3
// gdp: law live_holder_never_reclaimed: lockExists < 1 || holderDead >= 1 || emptyPastGrace >= 1 || result != 2
// gdp: law dead_holder_reclaimed: lockExists < 1 || sameProcess >= 1 || holderDead < 1 || result == 2
// gdp: law stale_empty_reclaimed: lockExists < 1 || sameProcess >= 1 || emptyPastGrace < 1 || result == 2
// gdp: law live_holder_waits: lockExists < 1 || sameProcess >= 1 || holderDead >= 1 || emptyPastGrace >= 1 || result == 1
export function decideLockAcquisition(
  lockExists: number,
  holderDead: number,
  emptyPastGrace: number,
  sameProcess: number,
): number {
  if (lockExists < 1) return 0
  if (sameProcess >= 1) return 3
  if (holderDead >= 1 || emptyPastGrace >= 1) return 2
  return 1
}

// mayReleaseLock: may the caller unlink the lock file?
//   tokenMatches: 1 = on-disk lock carries this caller's unique owner token.
//   result:       1 = unlink, 0 = keep (another owner now holds the lock).
// gdp: law release_requires_owner_token: tokenMatches >= 1 || result == 0
// gdp: law owner_may_release: tokenMatches < 1 || result == 1
export function mayReleaseLock(tokenMatches: number): number {
  if (tokenMatches >= 1) return 1
  return 0
}
