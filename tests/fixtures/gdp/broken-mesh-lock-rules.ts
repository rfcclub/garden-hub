// Negative control for cross-process Mesh lock rules (#256): releases the lock
// even when the on-disk owner token does not match. Must be refused by gdp-wired.

// gdp: law release_requires_owner_token: tokenMatches >= 1 || result == 0
// gdp: law owner_may_release: tokenMatches < 1 || result == 1
export function mayReleaseLock(tokenMatches: number): number {
  if (tokenMatches >= 0) return 1
  return 0
}
