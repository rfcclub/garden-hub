// Pure stateful serialization rule for the in-process Mesh sync queue (#255).
// ghub-dashboard-mail.mjs imports this function so gdp-wired proves the exact
// decision code that runs (Node 24+ strips the types).
//
// After #260, the cross-process file lock serializes synchronous read-modify-write
// commits on mesh-deliveries.json; this queue serializes full async syncMesh()
// executions (mutual exclusion of inbox/stage polls, FIFO admission, and tail
// recovery after rejection).
//
// Inputs:
//   running: 0 = idle, 1 = one sync currently in-flight
//   queued:  count of waiting callers in FIFO order (>= 0)
//   event:   0 = enqueue, 1 = complete, 2 = reject
//
// Return codes:
//   0 = idle (no active sync)
//   1 = run_now (caller starts immediately; running becomes 1)
//   2 = wait_fifo (caller waits in FIFO order; running stays 1)
//   3 = release_next (active caller settled; start next FIFO waiter, never poisoned)
//
// gdp: law idle_enqueue_runs_now: event != 0 || running >= 1 || result == 1
// gdp: law busy_enqueue_waits_fifo: event != 0 || running < 1 || result == 2
// gdp: law no_overlap_when_busy: event != 0 || running < 1 || result != 1
// gdp: law complete_releases_next: event != 1 || running < 1 || queued < 1 || result == 3
// gdp: law complete_empties_to_idle: event != 1 || running < 1 || queued >= 1 || result == 0
// gdp: law reject_releases_next: event != 2 || running < 1 || queued < 1 || result == 3
// gdp: law reject_empties_to_idle: event != 2 || running < 1 || queued >= 1 || result == 0
// gdp: law reject_never_poisons: event != 2 || running < 1 || result == 0 || result == 3
export function decideSyncQueueAction(running: number, queued: number, event: number): number {
  if (event === 0) {
    if (running >= 1) return 2
    return 1
  }
  if ((event === 1 || event === 2) && running >= 1) {
    if (queued >= 1) return 3
    return 0
  }
  return 0
}
