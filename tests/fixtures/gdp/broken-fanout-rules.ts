// Negative control: a replay with a changed payload is resent instead of
// refused, so the prover must report conflict_is_refused as broken.
// gdp: law conflict_is_refused: claimed < 1 || samePayload >= 1 || result == 0
export function fanoutCommand(claimed: number, samePayload: number): number {
  if (claimed < 1) return 1
  if (samePayload < 1) return 1
  return 2
}
