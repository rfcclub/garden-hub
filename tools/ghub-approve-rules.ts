// The write gate of the dashboard's approve route. ghub-github-approve.mjs imports this function, so the
// code gdp-wired proves is the code that runs (Node 24+ strips the types).
//
// Every argument is a flag: >= 1 means true. result: 1 = add the approval label, 0 = refuse.
// gdp: law never_closed: result == 0 || open >= 1
// gdp: law never_pull_request: result == 0 || pullRequest < 1
// gdp: law never_twice: result == 0 || approved < 1
// gdp: law never_parked: result == 0 || parked < 1
// gdp: law only_requested: result == 0 || requested >= 1
// gdp: law only_as_seen: result == 0 || unchanged >= 1
// gdp: law eligible_is_approved: open < 1 || pullRequest >= 1 || approved >= 1 || parked >= 1 || requested < 1 || unchanged < 1 || result == 1
export function mayApprove(open: number, pullRequest: number, approved: number, parked: number, requested: number, unchanged: number): number {
  if (open < 1) return 0
  if (pullRequest >= 1) return 0
  if (approved >= 1) return 0
  if (parked >= 1) return 0
  if (requested < 1) return 0
  if (unchanged < 1) return 0
  return 1
}
