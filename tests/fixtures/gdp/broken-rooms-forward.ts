// Negative control: the limit check is missing, so a mention keeps forwarding
// after the owner message used up its forwards, and the prover must report
// limit_stops_forward as broken.
// gdp: law limit_stops_forward: isOwner >= 1 || mentioned < 1 || used < limit || result == 2
export function forwardDecision(isOwner: number, mentioned: number, used: number, limit: number): number {
  if (isOwner >= 1) return 1
  if (mentioned < 1) return 0
  return 1
}
