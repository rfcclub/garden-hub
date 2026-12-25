// Negative control: the single-use check is missing, so the prover must report
// single_use as broken.
// gdp: law single_use: result == 0 || used < 1
export function pairingRedeems(used: number, expired: number, attemptsLeft: number): number {
  if (expired >= 1) return 0
  if (attemptsLeft < 1) return 0
  return 1
}
