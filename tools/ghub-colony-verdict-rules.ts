// Typed twin of the Colony verdict-cache eviction rule in dashboard/app.js (#230), so
// gdp-wired can read and prove it. The page cannot import a module, so the binding to the
// page is behavioural: tools/ghub-dashboard-colony-verdicts-230.test.mjs drives the real
// client in a DOM and asserts these decisions (unlisted dropped, stale dropped, a listed
// and fresh verdict kept).
//
// unlisted: the entry's order is no longer in the listing (>= 1) or still is (0).
// result:   1 = drop the entry, 0 = keep it. The prover reads parameters as any integer,
//           so every law is stated as an inequality that holds for all of them.
// gdp: law kept_implies_listed: result == 1 || unlisted < 1
// gdp: law unlisted_dropped: unlisted < 1 || result == 1
// gdp: law kept_implies_fresh: result == 1 || now - at < ttl
// gdp: law expired_dropped: now - at < ttl || result == 1
// gdp: law dropped_for_a_reason: result == 0 || unlisted >= 1 || now - at >= ttl
export function verdictDrop(unlisted: number, at: number, now: number, ttl: number): number {
  if (unlisted >= 1) return 1
  if (now - at >= ttl) return 1
  return 0
}
