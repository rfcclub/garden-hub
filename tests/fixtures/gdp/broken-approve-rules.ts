// Negative control: the parked check is missing, so the prover must report never_parked as broken.
// gdp: law never_parked: result == 0 || parked < 1
export function mayApprove(open: number, parked: number): number {
  if (open < 1) return 0
  return 1
}
