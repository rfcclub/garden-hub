// Pure per-metric budget rule for the dashboard performance bench (#285).
// ghub-perf-bench.mjs imports this function so gdp-wired proves the exact code
// that runs (Node 24+ strips the types).
//
// Every flag argument: >= 1 means true.
// judgeMetric return:
//   0 = ok (within budget, or neither measured nor budgeted)
//   1 = over (measured value is above its limit)
//   2 = unbudgeted (measured, but no limit exists)
//   3 = missing (a limit exists, but the report holds no value)
//
// gdp: law missing_metric_fails: present >= 1 || budgeted < 1 || result == 3
// gdp: law over_limit_fails: present < 1 || budgeted < 1 || value <= limit || result == 1
// gdp: law within_limit_passes: present < 1 || budgeted < 1 || value > limit || result == 0
// gdp: law unbudgeted_flagged: present < 1 || budgeted >= 1 || result == 2
// gdp: law absent_unbudgeted_ok: present >= 1 || budgeted >= 1 || result == 0
export function judgeMetric(present: number, budgeted: number, value: number, limit: number): number {
  if (present < 1) {
    if (budgeted >= 1) return 3
    return 0
  }
  if (budgeted < 1) return 2
  if (value > limit) return 1
  return 0
}
