// Negative control: the grant check is missing, so every paired device may approve and the prover
// must report grant_required as broken.
// gdp: law grant_required: result == 0 || deviceGranted >= 1
export function deviceMayApprove(masterOn: number, deviceToken: number, deviceGranted: number, revoked: number): number {
  if (masterOn < 1) return 0
  if (deviceToken < 1) return 0
  if (revoked >= 1) return 0
  return 1
}
