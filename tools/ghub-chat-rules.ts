// The decision rules of colony chat (#236): pairing code redemption, the
// wrong-code rate limit, device token acceptance, the delivery state a message
// may claim, and the size of a fan-out. ghub-pairing.mjs and
// ghub-dashboard-mail.mjs import these functions, so the code gdp-wired proves
// is the code that runs (Node 24+ strips the types).
//
// Every flag argument: >= 1 means true. result: 1 = yes, 0 = no, except where a
// law names a level or a count.

// pairingRedeems: may a pairing code be exchanged for a device token?
//   used:         the code was already exchanged once (single use).
//   expired:      the code is older than its 10-minute lifetime.
//   attemptsLeft: wrong codes allowed before the rate limit closes the window.
//   result:       1 = issue a device token, 0 = refuse.
// gdp: law single_use: result == 0 || used < 1
// gdp: law unexpired: result == 0 || expired < 1
// gdp: law attempts_left: result == 0 || attemptsLeft >= 1
// gdp: law eligible_is_redeemed: used >= 1 || expired >= 1 || attemptsLeft < 1 || result == 1
export function pairingRedeems(used: number, expired: number, attemptsLeft: number): number {
  if (used >= 1) return 0
  if (expired >= 1) return 0
  if (attemptsLeft < 1) return 0
  return 1
}

// pairingAttemptAllowed: may another redeem attempt be judged right now?
//   failures: wrong codes seen inside the rate-limit window.
//   limit:    wrong codes the window allows before refusing every attempt.
//   result:   1 = judge the attempt, 0 = rate limited.
// gdp: law blocked_at_limit: result == 0 || failures < limit
// gdp: law open_below_limit: failures >= limit || result == 1
export function pairingAttemptAllowed(failures: number, limit: number): number {
  if (failures >= limit) return 0
  return 1
}

// deviceUsable: does a presented device token authenticate?
//   revoked: the owner revoked this device.
//   expired: the device token is past its lifetime.
//   result:  1 = accept, 0 = refuse.
// gdp: law revoked_is_refused: result == 0 || revoked < 1
// gdp: law expired_is_refused: result == 0 || expired < 1
// gdp: law live_device_is_accepted: revoked >= 1 || expired >= 1 || result == 1
export function deviceUsable(revoked: number, expired: number): number {
  if (revoked >= 1) return 0
  if (expired >= 1) return 0
  return 1
}

// deliveryLevel: the strongest delivery state a message may claim from its
// recorded evidence. Levels: 0 = accepted (queued in the mail store), 1 = failed
// (transport receipt reported failure), 2 = prompt-accepted (transport receipt),
// 3 = acknowledged (recipient wrote an acknowledgement). Delivered (4), read (5)
// and answered (6) have no evidence path and are never returned.
//   acknowledged:    an acknowledgement file exists for the recipient.
//   promptAccepted:  a linked transport receipt reported prompt acceptance.
//   failed:          a linked transport receipt reported failure.
// gdp: law accepted_is_not_delivered: result <= 3
// gdp: law acknowledged_is_highest: result == 3 || acknowledged < 1
// gdp: law evidence_is_required: result == 0 || acknowledged >= 1 || promptAccepted >= 1 || failed >= 1
// gdp: law failed_needs_no_acceptance: result == 1 || failed < 1 || acknowledged >= 1 || promptAccepted >= 1
export function deliveryLevel(acknowledged: number, promptAccepted: number, failed: number): number {
  if (acknowledged >= 1) return 3
  if (promptAccepted >= 1) return 2
  if (failed >= 1) return 1
  return 0
}

// fanoutCount: how many recipients one fan-out request handles.
//   requested: recipients the sender addressed.
//   cap:       the most recipients one fan-out may carry.
//   result:    the number of recipients handled (0 when either side is empty).
// gdp: law within_cap: result <= cap || cap < 1
// gdp: law within_requested: result <= requested || requested < 1
// gdp: law positive_request_is_sent: requested < 1 || cap < 1 || result >= 1
export function fanoutCount(requested: number, cap: number): number {
  if (requested < 1) return 0
  if (cap < 1) return 0
  return Math.min(requested, cap)
}

// chatAccess: may this request use chat (#236)? The private-network web view
// needs no token when the owner enables it, but a credential that was presented
// and did not authenticate is never treated as anonymous.
//   device:            1 = a valid paired device token authenticated the request.
//   session:           1 = a valid dashboard session or session token did.
//   invalidCredential: 1 = the request explicitly presented a credential that failed.
//   webAllowed:        1 = the owner enabled the no-token private-network web view.
//   result:            1 = allow, 0 = refuse.
// gdp: law invalid_credential_is_refused: result == 0 || invalidCredential < 1 || device >= 1 || session >= 1
// gdp: law valid_credential_is_accepted: result == 1 || (device < 1 && session < 1)
// gdp: law anonymous_needs_web: result == 0 || device >= 1 || session >= 1 || webAllowed >= 1
// gdp: law web_view_is_open: result == 1 || webAllowed < 1 || invalidCredential >= 1 || device >= 1 || session >= 1
export function chatAccess(device: number, session: number, invalidCredential: number, webAllowed: number): number {
  if (device >= 1) return 1
  if (session >= 1) return 1
  if (invalidCredential >= 1) return 0
  if (webAllowed >= 1) return 1
  return 0
}

// fanoutCommand: what a fan-out command id may do when it is presented again.
//   claimed:     1 = the command id already holds a stored payload/recipient snapshot.
//   samePayload: 1 = the presented payload and recipient set match that snapshot.
//   result:      1 = send now, 2 = replay the stored result, 0 = refuse as a conflict.
// gdp: law fresh_command_sends: claimed >= 1 || result == 1
// gdp: law conflict_is_refused: claimed < 1 || samePayload >= 1 || result == 0
// gdp: law replay_never_resent: claimed < 1 || samePayload < 1 || result == 2
// gdp: law only_a_new_command_sends: result != 1 || claimed < 1
export function fanoutCommand(claimed: number, samePayload: number): number {
  if (claimed < 1) return 1
  if (samePayload < 1) return 0
  return 2
}
