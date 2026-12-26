// Negative control for Mesh sync queue rules (#255): allows overlapping
// execution when a sync is already running. Must be refused by gdp-wired.

// gdp: law busy_enqueue_waits_fifo: event != 0 || running < 1 || result == 2
// gdp: law no_overlap_when_busy: event != 0 || running < 1 || result != 1
export function decideSyncQueueAction(running: number, queued: number, event: number): number {
  if (event === 0) {
    if (running >= 999) return 2
    return 1
  }
  if ((event === 1 || event === 2) && running >= 1) {
    if (queued >= 1) return 3
    return 0
  }
  return 0
}
