// Negative control: the grant check is missing, so the prover must report shows_only_granted as broken.
// gdp: law shows_only_granted: result == 0 || granted >= 1
export function layoutShows(matches: number, granted: number): number {
  if (matches < 1) return 0
  return 1
}
