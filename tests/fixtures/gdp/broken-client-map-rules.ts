// Negative control: polling goes on while the page is hidden, a link outlives
// its time, and the default pin overrides what the user chose, so the prover
// must report all three laws as broken.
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

// gdp: law user_choice_never_overridden: chosen < 1 || result == 0
export function defaultPinApplies(chosen: number, pinned: number, written: number): number {
  if (pinned >= 1) return 0
  if (written < 1) return 0
  return 1
}
