// The decision rules of chat rooms (#334): which message triggers a delivery,
// how many forwards one owner message allows, which room messages a member may
// be sent as context, that one message reaches one member once, and what a
// resent command id may do. ghub-rooms.mjs imports these functions, so the code
// gdp-wired proves is the code that runs (Node 24+ strips the types).
//
// Every flag argument: >= 1 means true. result: 1 = yes, 0 = no, except where a
// law names another level or a count.

// forwardDecision: does a room message trigger a delivery to one member?
//   isOwner:   1 = the owner wrote the message (it goes to every member).
//   mentioned: 1 = the message is a member's reply that mentions this member as @name.
//   used:      forwards already made for the owner message this chain began with.
//   limit:     forwards one owner message allows in total.
//   result:    1 = deliver, 0 = no delivery, 2 = the limit stopped a forward
//              (the timeline says so).
// gdp: law owner_always_delivers: isOwner < 1 || result == 1
// gdp: law no_mention_no_delivery: isOwner >= 1 || mentioned >= 1 || result == 0
// gdp: law mention_within_limit_forwards: isOwner >= 1 || mentioned < 1 || used >= limit || result == 1
// gdp: law limit_stops_forward: isOwner >= 1 || mentioned < 1 || used < limit || result == 2
// gdp: law forward_needs_room_left: result != 1 || isOwner >= 1 || used < limit
export function forwardDecision(isOwner: number, mentioned: number, used: number, limit: number): number {
  if (isOwner >= 1) return 1
  if (mentioned < 1) return 0
  if (used >= limit) return 2
  return 1
}

// forwardsAfter: the forward count of an owner message after one more message
// was judged. Only a delivered forward counts; an owner message and a blocked
// or unmentioned reply leave it as it was.
// gdp: law never_past_limit: result <= limit || used >= limit
// gdp: law at_most_one_more: result <= used + 1
// gdp: law owner_is_free: isOwner < 1 || result == used
// gdp: law no_mention_is_free: mentioned >= 1 || result == used
// gdp: law mention_with_room_counts: isOwner >= 1 || mentioned < 1 || used >= limit || result == used + 1
export function forwardsAfter(isOwner: number, mentioned: number, used: number, limit: number): number {
  if (forwardDecision(isOwner, mentioned, used, limit) === 1 && isOwner < 1) return used + 1
  return used
}

// carryMessage: may a room message ride along as context in a delivery to a member?
//   wasMember: 1 = the member was on the message's member list when it was sent.
//   received:  1 = the member already received (or was told they missed) it.
//   result:    1 = carry it, 0 = leave it out.
// A removed and re-added member was not on the list for what was said in the gap.
// gdp: law non_member_never_carried: result == 0 || wasMember >= 1
// gdp: law received_never_repeated: result == 0 || received < 1
// gdp: law pending_member_message_is_carried: wasMember < 1 || received >= 1 || result == 1
export function carryMessage(wasMember: number, received: number): number {
  if (wasMember < 1) return 0
  if (received >= 1) return 0
  return 1
}

// mayDeliver: may a message be delivered to a member now?
//   delivered: 1 = this message was already delivered to this member.
//   result:    1 = deliver, 0 = refuse.
// gdp: law one_delivery_per_message_and_member: result == 0 || delivered < 1
// gdp: law first_delivery_goes: delivered >= 1 || result == 1
export function mayDeliver(delivered: number): number {
  if (delivered >= 1) return 0
  return 1
}

// roomCommand: what a room send command id may do when it is presented again.
//   claimed:     1 = the command id already holds a stored message.
//   samePayload: 1 = the presented room and text match that message.
//   result:      1 = post now, 2 = replay the stored message, 0 = refuse as a conflict.
// gdp: law fresh_command_posts: claimed >= 1 || result == 1
// gdp: law conflict_is_refused: claimed < 1 || samePayload >= 1 || result == 0
// gdp: law replay_posts_nothing: claimed < 1 || samePayload < 1 || result == 2
// gdp: law only_a_new_command_posts: result != 1 || claimed < 1
export function roomCommand(claimed: number, samePayload: number): number {
  if (claimed < 1) return 1
  if (samePayload < 1) return 0
  return 2
}

// inRoomAt: was a member in the room when a message was written?
//   joined: when the member's stay began, in ms.
//   left:   when it ended in ms, or -1 while the member is still in.
//   wrote:  when the message was written, in ms.
//   result: 1 = in the room at that moment, 0 = away.
// A reply belongs to the members of the room when it was written, not when the
// hub ingests it.
// gdp: law before_joining_is_away: wrote >= joined || result == 0
// gdp: law after_leaving_is_away: left < 0 || wrote < left || result == 0
// gdp: law inside_the_stay_is_in: wrote < joined || (left >= 0 && wrote >= left) || result == 1
export function inRoomAt(joined: number, left: number, wrote: number): number {
  if (wrote < joined) return 0
  if (left >= 0 && wrote >= left) return 0
  return 1
}
