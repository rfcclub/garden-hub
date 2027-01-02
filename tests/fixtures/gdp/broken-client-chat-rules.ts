// Negative control: an offline session that is newer replaces the online one,
// and a quiet row stays listed, so the prover must report both laws as broken.
// gdp: law offline_never_beats_online: online >= 1 || bestOnline < 1 || result == 0
export function sessionBeats(online: number, bestOnline: number, newer: number): number {
  if (newer >= 1) return 1
  if (online >= 1 && bestOnline < 1) return 1
  return 0
}

// gdp: law quiet_row_hidden: age < limit || showArchived >= 1 || result == 0
export function threadListed(age: number, limit: number, showArchived: number): number {
  if (showArchived >= 1) return 1
  if (age > limit) return 0
  return 1
}
