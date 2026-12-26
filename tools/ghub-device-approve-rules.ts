// The hub-side gate of the paired-device approval routes (#265).
// ghub-dashboard.mjs imports these functions, so the code gdp-wired proves is
// the code that runs (Node 24+ strips the types).
//
// Every argument is a flag: >= 1 means true. result: 1 = yes, 0 = no.

// deviceMayApprove: may this request approve or list waiting issues?
//   masterOn:      1 = approveFromDashboard is on (the master switch, default off).
//   deviceToken:   1 = the request presented a paired device's own token that the
//                  hub accepted. A web session, the owner token and an
//                  unauthenticated view are all 0.
//   deviceGranted: 1 = the operator granted this device the approval permission
//                  (off for every device until granted).
//   revoked:       1 = the device is revoked or expired right now. Read from the
//                  store on every request, so revocation takes effect at once.
// gdp: law master_switch_required: result == 0 || masterOn >= 1
// gdp: law device_token_required: result == 0 || deviceToken >= 1
// gdp: law grant_required: result == 0 || deviceGranted >= 1
// gdp: law revoked_never_approves: result == 0 || revoked < 1
// gdp: law granted_device_is_allowed: masterOn < 1 || deviceToken < 1 || deviceGranted < 1 || revoked >= 1 || result == 1
export function deviceMayApprove(masterOn: number, deviceToken: number, deviceGranted: number, revoked: number): number {
  if (masterOn < 1) return 0
  if (deviceToken < 1) return 0
  if (deviceGranted < 1) return 0
  if (revoked >= 1) return 0
  return 1
}

// approvalAdmitted: may this approval start now?
//   allowed:   1 = deviceMayApprove said yes.
//   inFlight:  1 = an approval for the same issue is already running, so a
//              double tap or a repeated request must not write twice.
// gdp: law admitted_needs_permission: result == 0 || allowed >= 1
// gdp: law admitted_once: result == 0 || inFlight < 1
// gdp: law permitted_first_request_runs: allowed < 1 || inFlight >= 1 || result == 1
export function approvalAdmitted(allowed: number, inFlight: number): number {
  if (allowed < 1) return 0
  if (inFlight >= 1) return 0
  return 1
}
