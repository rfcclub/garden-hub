// Negative control (#372): the lane and Forge status read forwarded without a
// device token. gdp-wired must refuse the law.
// gdp: law status_needs_token: pathKind != 8 || result == 0 || hasToken >= 1
export function proxyAllows(method: number, pathKind: number, hasToken: number): number {
  if (pathKind === 8) return method === 0 ? 1 : 0
  return 0
}
