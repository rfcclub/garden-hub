// Negative control: a replayed command id with the same payload posts again
// instead of replaying the stored message, and the prover must report
// replay_posts_nothing as broken.
// gdp: law replay_posts_nothing: claimed < 1 || samePayload < 1 || result == 2
export function roomCommand(claimed: number, samePayload: number): number {
  if (claimed < 1) return 1
  if (samePayload < 1) return 0
  return 1
}
