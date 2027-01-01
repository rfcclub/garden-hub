// Negative control: the approval route is forwarded over plain HTTP on a shared network, so the
// prover must report approval_needs_secure_transport as broken.
// gdp: law approval_needs_secure_transport: pathKind < 4 || pathKind > 5 || secureTransport >= 1 || result == 0
export function proxyAllows(method: number, pathKind: number, hasToken: number, secureTransport: number): number {
  if (pathKind === 5) return method === 1 && hasToken >= 1 ? 1 : 0
  return 0
}
