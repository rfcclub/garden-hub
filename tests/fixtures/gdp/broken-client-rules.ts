// Negative control: the client shell forwards owner-only pairing management
// and returns a redeem response with its token visible, so the prover must
// report management_never_forwarded and token_never_visible as broken.
// gdp: law management_never_forwarded: pathKind != 3 || result == 0
// gdp: law only_known_routes_forwarded: result != 1 || pathKind <= 2
export function proxyAllows(method: number, pathKind: number, hasToken: number): number {
  if (pathKind === 2) return method === 1 ? 1 : 0
  if (pathKind === 0) return method === 0 && hasToken >= 1 ? 1 : 0
  if (pathKind === 1) return method === 1 && hasToken >= 1 ? 1 : 0
  return 1
}

// gdp: law token_never_visible: result != 1 || bodyHasToken < 1
// gdp: law clean_body_visible: bodyHasToken >= 1 || result == 1
export function tokenVisible(bodyHasToken: number): number {
  return 1
}
