// Negative control: the client shell forwards an attachment upload as any
// method and without a device token, and forwards the owner-only attachment
// list as a read, so the prover must report attachment_needs_token,
// attachment_upload_is_post and attachment_read_is_get as broken.
// gdp: law attachment_needs_token: pathKind < 6 || hasToken >= 1 || result == 0
// gdp: law attachment_upload_is_post: pathKind != 6 || method == 1 || result == 0
// gdp: law attachment_read_is_get: pathKind != 7 || method == 0 || result == 0
// gdp: law management_never_forwarded: pathKind != 3 || result == 0
export function proxyAllows(method: number, pathKind: number, hasToken: number, secureTransport: number): number {
  if (pathKind === 6) return 1
  if (pathKind === 7) return 1
  if (pathKind === 3) return method === 0 ? 1 : 0
  return 0
}
