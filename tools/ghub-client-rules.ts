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
//              (pairing code issue, device list/revoke, other routes),
//              4 = waiting-issue list (GET /api/device/approvals),
//              5 = issue approval (POST /api/device/approve) (#265),
//              6 = attachment upload (POST /api/mail/attachments) (#364),
//              7 = attachment read (GET /api/mail/attachments/<id>) (#364),
//              8 = lane, Forge or map status (GET /api/device/lanes, /forge, /activity) (#372).
//   hasToken:  1 = the shell holds a stored, unrevoked device token.
//   secureTransport: 1 = the hub URL is https or loopback (approvalTransportAllowed).
//   result:    1 = forward, 0 = refuse.
// The shell never holds the owner credential, so owner-only pairing management
// is never forwarded; redeem is the one route that needs no token, because the
// pairing code is the credential and the shell stores the token it returns.
// The two attachment routes carry a chat file; they need the device token and
// are exactly one upload and one read. The list, any other method and any other
// path under /api/mail/attachments stay owner-only (pathKind 3).
// The two approval routes need the device token and a transport that does not
// expose it on a shared network; the hub decides whether the device may approve.
// gdp: law redeem_needs_no_token: pathKind != 2 || method != 1 || result == 1
// gdp: law mail_read_needs_token: pathKind != 0 || result == 0 || hasToken >= 1
// gdp: law mail_send_needs_token: pathKind != 1 || result == 0 || hasToken >= 1
// gdp: law management_never_forwarded: pathKind != 3 || result == 0
// gdp: law only_known_routes_forwarded: result != 1 || pathKind <= 8
// gdp: law get_never_sends: method != 0 || result == 0 || pathKind == 0 || pathKind == 4 || pathKind == 7 || pathKind == 8
// gdp: law status_needs_token: pathKind != 8 || result == 0 || hasToken >= 1
// gdp: law status_read_is_get: pathKind != 8 || method == 0 || result == 0
// gdp: law token_status_is_forwarded: pathKind != 8 || method != 0 || hasToken < 1 || result == 1
// gdp: law post_never_reads: pathKind != 0 || method == 0 || result == 0
// gdp: law token_needed_for_mail: pathKind > 1 || hasToken >= 1 || result == 0
// gdp: law approval_needs_token: pathKind < 4 || hasToken >= 1 || result == 0
// gdp: law approval_needs_secure_transport: pathKind < 4 || pathKind > 5 || secureTransport >= 1 || result == 0
// gdp: law approval_list_is_get: pathKind != 4 || method == 0 || result == 0
// gdp: law approval_write_is_post: pathKind != 5 || method == 1 || result == 0
// gdp: law attachment_needs_token: pathKind < 6 || hasToken >= 1 || result == 0
// gdp: law attachment_upload_is_post: pathKind != 6 || method == 1 || result == 0
// gdp: law attachment_read_is_get: pathKind != 7 || method == 0 || result == 0
// gdp: law token_upload_is_forwarded: pathKind != 6 || method != 1 || hasToken < 1 || result == 1
// gdp: law token_read_is_forwarded: pathKind != 7 || method != 0 || hasToken < 1 || result == 1
// gdp: law secure_approval_is_forwarded: pathKind != 4 || method != 0 || hasToken < 1 || secureTransport < 1 || result == 1
export function proxyAllows(method: number, pathKind: number, hasToken: number, secureTransport: number): number {
  if (pathKind === 2) return method === 1 ? 1 : 0
  if (pathKind === 0) return method === 0 && hasToken >= 1 ? 1 : 0
  if (pathKind === 1) return method === 1 && hasToken >= 1 ? 1 : 0
  if (pathKind === 4) return method === 0 && hasToken >= 1 && secureTransport >= 1 ? 1 : 0
  if (pathKind === 5) return method === 1 && hasToken >= 1 && secureTransport >= 1 ? 1 : 0
  if (pathKind === 6) return method === 1 && hasToken >= 1 ? 1 : 0
  if (pathKind === 7) return method === 0 && hasToken >= 1 ? 1 : 0
  if (pathKind === 8) return method === 0 && hasToken >= 1 ? 1 : 0
  return 0
}

// approvalTransportAllowed: may an approval travel to this hub URL?
//   https:     1 = the URL uses https.
//   loopback:  1 = the host is this machine (127.0.0.0/8, ::1, localhost).
//   result:    1 = allow, 0 = refuse.
// Chat may use plain HTTP on a private network (hubUrlAllowed). An approval
// writes to GitHub on the owner's behalf, so plain HTTP is accepted only when
// the traffic never leaves this machine; a shared network needs https.
// gdp: law https_approval_allowed: https < 1 || result == 1
// gdp: law plain_loopback_approval_allowed: https >= 1 || loopback < 1 || result == 1
// gdp: law plain_shared_approval_refused: https >= 1 || loopback >= 1 || result == 0
// gdp: law approval_needs_https_or_loopback: result != 1 || https >= 1 || loopback >= 1
export function approvalTransportAllowed(https: number, loopback: number): number {
  if (https >= 1) return 1
  if (loopback >= 1) return 1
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

// hubChangeKeepsToken: what the shell does with the stored device token when
// the hub address is set (#263).
//   changed: 1 = the new address differs from the current one.
//   result:  1 = keep the token, 0 = forget it (together with cached page state).
// A device token belongs to one hub. Pointing the client at another address
// forgets it first, so the token is never sent to an address the owner did not
// pair with; setting the same address again changes nothing.
// gdp: law changed_address_forgets_token: changed < 1 || result == 0
// gdp: law same_address_keeps_token: changed >= 1 || result == 1
export function hubChangeKeepsToken(changed: number): number {
  if (changed >= 1) return 0
  return 1
}

// replyDelivered: may a hub reply be handed back to the page?
//   sameHub: 1 = the hub address is the one the request was sent to.
//   result:  1 = deliver, 0 = drop.
// A request still in flight when the address changes would otherwise store a
// token from the old hub or show its messages under the new one.
// gdp: law other_hub_reply_dropped: result != 1 || sameHub >= 1
// gdp: law same_hub_reply_delivered: sameHub < 1 || result == 1
export function replyDelivered(sameHub: number): number {
  if (sameHub >= 1) return 1
  return 0
}

// pathStable: may the shell forward a hub path as it classified it?
//   normalized: 1 = the raw path carries a dot segment, a backslash, a fragment
//               or an encoded separator, so its meaning changes when a URL
//               parser resolves it.
//   stable:     1 = the path a URL parser resolves is byte-identical to the raw
//               path the shell classified.
//   result:     1 = forward, 0 = refuse.
// The shell classifies a path to decide whether the page may reach it, and then
// the hub resolves that same path. `/api/mail/threads/../pairing/devices`
// classifies as a mail read and arrives at the hub as pairing management, so
// the path that is judged must be the path that is sent.
// gdp: law changed_path_refused: result != 1 || normalized < 1
// gdp: law unstable_path_refused: result != 1 || stable >= 1
// gdp: law clean_path_forwarded: normalized >= 1 || stable < 1 || result == 1
export function pathStable(normalized: number, stable: number): number {
  if (normalized >= 1) return 0
  if (stable < 1) return 0
  return 1
}

// shellRequestAllowed: may the desktop shell answer this page request?
//   originPresent: 1 = the request carries an Origin header.
//   originMatches: 1 = that Origin is exactly the origin the shell listens on.
//   clientHeader:  1 = the request carries the shell page's own client header,
//                  which a cross-site page cannot add without a CORS preflight
//                  (the shell never answers one).
//   hostMatches:   1 = the Host header names the address the shell listens on
//                  (a rebinding host does not).
//   safeMethod:    1 = GET or HEAD, a method a browser sends without an Origin
//                  header when the request is same-origin.
//   result:        1 = answer, 0 = refuse.
// A same-origin GET from the shell's own page carries no Origin header, so the
// header and the host are what separate it from a cross-site no-cors GET. A
// write always carries the Origin, so a write without one is never the page's.
// gdp: law foreign_host_refused: result != 1 || hostMatches >= 1
// gdp: law foreign_origin_refused: result != 1 || originPresent < 1 || originMatches >= 1
// gdp: law write_needs_origin: result != 1 || originPresent >= 1 || safeMethod >= 1
// gdp: law read_needs_client_header: result != 1 || originPresent >= 1 || safeMethod < 1 || clientHeader >= 1
// gdp: law host_and_origin_allowed: hostMatches < 1 || originPresent < 1 || originMatches < 1 || result == 1
// gdp: law host_and_client_header_allowed: hostMatches < 1 || originPresent >= 1 || safeMethod < 1 || clientHeader < 1 || result == 1
export function shellRequestAllowed(originPresent: number, originMatches: number, clientHeader: number, hostMatches: number, safeMethod: number): number {
  if (hostMatches < 1) return 0
  if (originPresent >= 1) return originMatches >= 1 ? 1 : 0
  if (safeMethod >= 1) return clientHeader >= 1 ? 1 : 0
  return 0
}

// fanoutTargetAction: what "Send" does for one target of a message that goes
// to several sessions of an agent, one POST each. The page keeps one record per
// target and mirrors this function (clients/shared/client.js).
//   recorded:    1 = this target was tried before.
//   sameMessage: 1 = the record holds the same text and files as the draft.
//   sent:        1 = the hub accepted the recorded send.
//   sameAddress: 1 = the target still has the address the record was sent to.
//   result:      0 = send nothing, 1 = repeat the recorded request with its
//                command id, 2 = send a new request with a new command id.
// A retry never resends to a target that already has the message, and repeats
// a failed request unchanged, so a send that did reach the hub is not doubled.
// The hub refuses a command id reused with another payload.
// gdp: law sent_target_never_resent: recorded < 1 || sameMessage < 1 || sent < 1 || result == 0
// gdp: law untried_target_never_skipped: result != 0 || recorded >= 1
// gdp: law changed_message_never_skipped: result != 0 || sameMessage >= 1
// gdp: law unsent_target_never_skipped: result != 0 || sent >= 1
// gdp: law untried_target_gets_new_command: recorded >= 1 || result == 2
// gdp: law changed_message_gets_new_command: sameMessage >= 1 || result == 2
// gdp: law moved_target_gets_new_command: sent >= 1 || sameAddress >= 1 || result == 2
// gdp: law retry_repeats_command: recorded < 1 || sameMessage < 1 || sent >= 1 || sameAddress < 1 || result == 1
export function fanoutTargetAction(recorded: number, sameMessage: number, sent: number, sameAddress: number): number {
  if (recorded < 1) return 2
  if (sameMessage < 1) return 2
  if (sent >= 1) return 0
  if (sameAddress < 1) return 2
  return 1
}

// activityPollAllowed: may the page ask the hub for live map activity now? The
// page mirrors this function (clients/shared/client.js) and uses it both to
// run the map and to send each poll.
//   paired:      1 = this device holds a pairing.
//   mapShown:    1 = the map is the screen on display.
//   visible:     1 = the page is visible, not hidden or in the background.
//   busy:        1 = a poll is still in flight.
//   coolingDown: 1 = the hub refused the route a short while ago.
//   result:      1 = poll, 0 = do nothing.
// gdp: law unpaired_never_polls: paired >= 1 || result == 0
// gdp: law other_screen_never_polls: mapShown >= 1 || result == 0
// gdp: law hidden_page_never_polls: visible >= 1 || result == 0
// gdp: law polls_never_overlap: busy < 1 || result == 0
// gdp: law refused_route_rests: coolingDown < 1 || result == 0
// gdp: law shown_map_polls: paired < 1 || mapShown < 1 || visible < 1 || busy >= 1 || coolingDown >= 1 || result == 1
export function activityPollAllowed(paired: number, mapShown: number, visible: number, busy: number, coolingDown: number): number {
  if (paired < 1) return 0
  if (mapShown < 1) return 0
  if (visible < 1) return 0
  if (busy >= 1) return 0
  if (coolingDown >= 1) return 0
  return 1
}

// linkAlive: is a link on the map still drawn? clients/shared/map.js mirrors it.
//   age:    milliseconds since the last message in that direction.
//   ttl:    how long a link lasts.
//   result: 1 = draw it, 0 = remove it.
// gdp: law expired_link_removed: age < ttl || result == 0
// gdp: law fresh_link_kept: age >= ttl || result == 1
export function linkAlive(age: number, ttl: number): number {
  if (age >= ttl) return 0
  return 1
}

// sessionBeats: one conversation row can have several sessions; does a candidate
// replace the session picked so far? The page mirrors it.
//   online:     1 = the hub says the candidate is online.
//   bestOnline: 1 = the session picked so far is online.
//   newer:      1 = the candidate's last message is newer.
//   result:     1 = take the candidate, 0 = keep the pick.
// gdp: law online_beats_offline: online < 1 || bestOnline >= 1 || result == 1
// gdp: law offline_never_beats_online: online >= 1 || bestOnline < 1 || result == 0
// gdp: law among_equals_newer_wins: (online >= 1 && bestOnline < 1) || (online < 1 && bestOnline >= 1) || newer < 1 || result == 1
// gdp: law among_equals_older_loses: (online >= 1 && bestOnline < 1) || (online < 1 && bestOnline >= 1) || newer >= 1 || result == 0
export function sessionBeats(online: number, bestOnline: number, newer: number): number {
  if (online >= 1 && bestOnline < 1) return 1
  if (online < 1 && bestOnline >= 1) return 0
  if (newer >= 1) return 1
  return 0
}

// threadListed: is a conversation row in the list? The page mirrors it.
//   age:          milliseconds since the row's newest message.
//   limit:        how long a quiet row stays listed.
//   showArchived: 1 = the owner asked for archived rows too.
//   result:       1 = list it, 0 = leave it out.
// gdp: law active_row_listed: age >= limit || result == 1
// gdp: law quiet_row_hidden: age < limit || showArchived >= 1 || result == 0
// gdp: law archive_setting_lists_all: showArchived < 1 || result == 1
export function threadListed(age: number, limit: number, showArchived: number): number {
  if (showArchived >= 1) return 1
  if (age >= limit) return 0
  return 1
}

// needsAnswer: is a conversation waiting for the owner? The page mirrors it.
//   fromAgent:    1 = the row's newest message is the agent's, 0 = the owner's.
//   age:          milliseconds since the row's newest message.
//   limit:        how long a quiet row stays listed.
//   showArchived: 1 = the owner asked for archived rows too.
//   result:       1 = it is under "Needs you", 0 = it is not.
// gdp: law answered_row_removed: fromAgent >= 1 || result == 0
// gdp: law fresh_raise_listed: fromAgent < 1 || age >= limit || result == 1
// gdp: law archived_raise_hidden: age < limit || showArchived >= 1 || result == 0
export function needsAnswer(fromAgent: number, age: number, limit: number, showArchived: number): number {
  if (fromAgent < 1) return 0
  if (showArchived >= 1) return 1
  if (age >= limit) return 0
  return 1
}
