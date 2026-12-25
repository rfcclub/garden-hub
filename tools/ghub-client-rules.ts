// The decision rules of the paired-device client shells (#236). The desktop
// shell (tools/ghub-desktop.mjs) and the mobile shell hold the device token in
// the operating system's secure storage and never hand it to the page they
// display, so every request the page makes is judged here before it is
// forwarded to the hub, and every response is judged before the page sees it.
// ghub-desktop.mjs imports these functions, so the code gdp-wired proves is
// the code that runs (Node 24+ strips the types).
//
// Every flag argument: >= 1 means true. result: 1 = yes, 0 = no.

// proxyAllows: may the shell forward this page request to the hub?
//   method:    0 = GET, 1 = POST.
//   pathKind:  0 = mail read (GET /api/mail/...), 1 = mail send or Mesh sync
//              (POST /api/mail/messages, POST /api/mail/mesh/sync),
//              2 = pairing redeem (POST /api/pairing/redeem), 3 = anything else
//              (pairing code issue, device list/revoke, other routes).
//   hasToken:  1 = the shell holds a stored, unrevoked device token.
//   result:    1 = forward, 0 = refuse.
// The shell never holds the owner credential, so owner-only pairing management
// is never forwarded; redeem is the one route that needs no token, because the
// pairing code is the credential and the shell stores the token it returns.
// gdp: law redeem_needs_no_token: pathKind != 2 || method != 1 || result == 1
// gdp: law mail_read_needs_token: pathKind != 0 || result == 0 || hasToken >= 1
// gdp: law mail_send_needs_token: pathKind != 1 || result == 0 || hasToken >= 1
// gdp: law management_never_forwarded: pathKind != 3 || result == 0
// gdp: law only_known_routes_forwarded: result != 1 || pathKind <= 2
// gdp: law get_never_sends: method != 0 || result == 0 || pathKind == 0
// gdp: law post_never_reads: pathKind != 0 || method == 0 || result == 0
// gdp: law token_needed_for_mail: pathKind > 1 || hasToken >= 1 || result == 0
export function proxyAllows(method: number, pathKind: number, hasToken: number): number {
  if (pathKind === 2) return method === 1 ? 1 : 0
  if (pathKind === 0) return method === 0 && hasToken >= 1 ? 1 : 0
  if (pathKind === 1) return method === 1 && hasToken >= 1 ? 1 : 0
  return 0
}

// tokenVisible: may this response body be handed to the page as it arrived?
//   bodyHasToken: 1 = the response carries a device token (a successful redeem).
//   result:       1 = the page may see the body, 0 = the shell must strip the
//                 token and keep it in secure storage before showing anything.
// gdp: law token_never_visible: result != 1 || bodyHasToken < 1
// gdp: law clean_body_visible: bodyHasToken >= 1 || result == 1
export function tokenVisible(bodyHasToken: number): number {
  if (bodyHasToken >= 1) return 0
  return 1
}

// storeDecision: what the shell does with a redeem response's token.
//   status:    0 = redeem refused, 1 = redeem succeeded.
//   hasToken:  1 = the body carries a usable device token.
//   result:    0 = nothing stored, 1 = store the token in secure storage.
// A refused redeem stores nothing, and a success without a token stores nothing.
// gdp: law only_success_stores: result != 1 || status >= 1
// gdp: law only_token_stores: result != 1 || hasToken >= 1
// gdp: law success_stores: status < 1 || hasToken < 1 || result == 1
export function storeDecision(status: number, hasToken: number): number {
  if (status >= 1 && hasToken >= 1) return 1
  return 0
}

// hubUrlAllowed: may the client talk to this hub URL?
//   https:        1 = the URL uses https.
//   privateHost:  1 = the host is loopback or a private-network address
//                 (127.0.0.0/8, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16,
//                 ::1, fc00::/7, or a bare single-label host name).
//   result:       1 = allow, 0 = refuse.
// The hub's default listener is loopback over plain HTTP; a private-network
// listener is the owner's decision. A public host over plain HTTP is refused,
// because the device token would travel in the clear across the internet.
// gdp: law https_always_allowed: https < 1 || result == 1
// gdp: law plain_http_needs_private_host: result != 1 || https >= 1 || privateHost >= 1
// gdp: law private_http_allowed: https >= 1 || privateHost < 1 || result == 1
// gdp: law public_plain_refused: https >= 1 || privateHost >= 1 || result == 0
export function hubUrlAllowed(https: number, privateHost: number): number {
  if (https >= 1) return 1
  if (privateHost >= 1) return 1
  return 0
}
