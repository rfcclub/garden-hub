// Negative control for Mesh sync queue rules (#255): poisons the queue on
// rejection instead of releasing the next waiter or returning to idle.

// gdp: law reject_releases_next: event != 2 || running < 1 || queued < 1 || result == 3
// gdp: law reject_never_poisons: event != 2 || running < 1 || result == 0 || result == 3
export function decideSyncQueueAction(running: number, queued: number, event: number): number {
  if (event === 0) {
    if (running >= 1) return 2
    return 1
  }
  if (event === 1 && running >= 1) {
    if (queued >= 1) return 3
    return 0
  }
  if (event === 2 && running >= 1) return 4
  return 0
}
