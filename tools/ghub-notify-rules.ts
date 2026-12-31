// Decision rules for the Android client's message notifications (#335).
// Proven with gdp-wired (scripts/test-gdp-wired.sh). The Kotlin rule in
// android/app/src/main/java/com/anima/gardenhub/NotifyRules.kt follows these
// functions one for one, and its unit test walks the same truth table.

// notifyDecision: does one incoming message post a notification?
//   enabled:  1 = the owner turned notifications on (the setting).
//   paired:   1 = this device still holds a device token the hub accepts.
//   incoming: 1 = the message was written to the owner, not by the owner.
//   newer:    1 = the message is after the persisted cursor (not yet seen).
//   muted:    1 = the owner muted this conversation.
//   result:   1 = notify, 0 = stay silent.
// The cursor makes a message notify at most once, whatever the reconnects and
// restarts. A muted conversation, a revoked device and a switched-off setting
// never notify.
// gdp: law muted_never_notifies: result != 1 || muted < 1
// gdp: law revoked_never_notifies: result != 1 || paired >= 1
// gdp: law disabled_never_notifies: result != 1 || enabled >= 1
// gdp: law seen_never_notifies: result != 1 || newer >= 1
// gdp: law outgoing_never_notifies: result != 1 || incoming >= 1
// gdp: law fresh_incoming_notifies: enabled < 1 || paired < 1 || incoming < 1 || newer < 1 || muted >= 1 || result == 1
export function notifyDecision(enabled: number, paired: number, incoming: number, newer: number, muted: number): number {
  if (enabled < 1) return 0
  if (paired < 1) return 0
  if (incoming < 1) return 0
  if (newer < 1) return 0
  if (muted >= 1) return 0
  return 1
}

// cursorNext: where the persisted cursor stands after a poll.
//   cursor: the position (an ordering rank) stored now.
//   seen:   the newest position in the hub's answer, muted or not.
//   result: the position to store.
// The cursor only moves forward, and it passes everything the poll saw,
// muted conversations included, so an unmuted conversation never replays.
// gdp: law cursor_never_moves_back: result >= cursor
// gdp: law cursor_passes_seen: result >= seen
// gdp: law cursor_is_a_known_position: result == cursor || result == seen
export function cursorNext(cursor: number, seen: number): number {
  if (seen > cursor) return seen
  return cursor
}

// summaryCollapsed: is a poll's worth of new messages shown as one summary?
//   fresh:  how many conversations have a message to notify.
//   result: 1 = one summary notification, 0 = one notification each.
// A backlog (after a long offline time) never floods the shade.
// gdp: law backlog_is_one_summary: fresh < 2 || result == 1
// gdp: law single_message_is_not_summary: fresh >= 2 || result == 0
export function summaryCollapsed(fresh: number): number {
  if (fresh >= 2) return 1
  return 0
}
