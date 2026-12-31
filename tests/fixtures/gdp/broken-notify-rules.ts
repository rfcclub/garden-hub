// Negative control: a notifier that ignores the mute, the revocation and the
// cursor, and a cursor that can move back, so the prover must report
// muted_never_notifies, revoked_never_notifies, seen_never_notifies and
// cursor_never_moves_back as broken.
// gdp: law muted_never_notifies: result != 1 || muted < 1
// gdp: law revoked_never_notifies: result != 1 || paired >= 1
// gdp: law seen_never_notifies: result != 1 || newer >= 1
export function notifyDecision(enabled: number, paired: number, incoming: number, newer: number, muted: number): number {
  if (incoming < 1) return 0
  return 1
}

// gdp: law cursor_never_moves_back: result >= cursor
export function cursorNext(cursor: number, seen: number): number {
  return seen
}
