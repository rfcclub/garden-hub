// Negative control: a retry that repeats every recorded target, including the
// ones the hub already accepted, so the prover must report
// sent_target_never_resent as broken.
// gdp: law sent_target_never_resent: recorded < 1 || sameMessage < 1 || sent < 1 || result == 0
export function fanoutTargetAction(recorded: number, sameMessage: number, sent: number, sameAddress: number): number {
  if (recorded < 1) return 2
  if (sameMessage < 1) return 2
  return 1
}
