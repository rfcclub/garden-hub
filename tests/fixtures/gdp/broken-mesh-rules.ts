// Negative control: a recorded reply is ignored, so the prover must report
// answered_needs_reply and reply_wins as broken.
// gdp: law answered_needs_reply: result != 3 || replied >= 1
// gdp: law reply_wins: replied < 1 || result == 3
export function meshStage(accepted: number, delivered: number, visible: number, replied: number, failed: number): number {
  if (visible >= 1) return 2
  if (delivered >= 1) return 1
  if (failed >= 1) return 4
  if (accepted >= 1) return 0
  return 0
}
