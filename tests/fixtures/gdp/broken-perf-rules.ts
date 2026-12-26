// Negative control for the perf budget rule (#285): skips a limit once the
// metric is absent. Must be refused by gdp-wired.

// gdp: law missing_metric_fails: present >= 1 || budgeted < 1 || result == 3
export function judgeMetric(present: number, budgeted: number, value: number, limit: number): number {
  if (present < 1) return 0
  if (budgeted < 1) return 2
  if (value > limit) return 1
  return 0
}
