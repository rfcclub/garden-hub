// Typed twin of the pure rules in ghub-agent-signals.mjs, so gdp-wired can read
// and prove them. ghub-agent-signals.test.mjs checks both agree on samples.

// gdp: law never_regresses: result >= last
// gdp: law keeps_newest: result >= seq
export function advanceSeq(last: number, seq: number): number {
  return seq > last ? seq : last
}

// gdp: law never_ahead: result <= observedAt || result == received
export function clampObserved(observedAt: number, received: number, maxSkew: number): number {
  return observedAt > received + maxSkew ? received : observedAt
}
