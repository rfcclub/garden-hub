// Negative control: polling goes on while the page is hidden and a link
// outlives its time, so the prover must report both laws as broken.
// gdp: law hidden_page_never_polls: visible >= 1 || result == 0
export function activityPollAllowed(paired: number, mapShown: number, visible: number, busy: number, coolingDown: number): number {
  if (paired < 1) return 0
  if (mapShown < 1) return 0
  if (busy >= 1) return 0
  if (coolingDown >= 1) return 0
  return 1
}

// gdp: law expired_link_removed: age < ttl || result == 0
export function linkAlive(age: number, ttl: number): number {
  if (age > ttl) return 0
  return 1
}
