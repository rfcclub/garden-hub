// Pure durability and recovery decisions for Mesh mail sync (#254).
// ghub-dashboard-mail.mjs imports these functions so gdp-wired proves the exact
// code that runs (Node 24+ strips the types).
//
// Every flag argument: >= 1 means true. result: 1 = yes, 0 = no.

// shouldAdvanceInboxCursor: may the persisted inbox cursor advance past an item?
//   recorded:  the inbound mail record was durably written (or deduplicated).
//   skippable: the item is permanently malformed and can never be recorded.
// gdp: law recoverable_failure_holds_cursor: recorded >= 1 || skippable >= 1 || result == 0
// gdp: law recorded_advances_cursor: recorded < 1 || result == 1
// gdp: law skippable_advances_cursor: skippable < 1 || result == 1
export function shouldAdvanceInboxCursor(recorded: number, skippable: number): number {
  if (recorded >= 1) return 1
  if (skippable >= 1) return 1
  return 0
}

// shouldClaimReplied: may local conversation events claim `replied` (`answered`)?
//   remoteReplied: the remote stage reported `replied` (or recorded replies).
//   failedReplies: count of recorded replies that failed local mail-store persistence.
// gdp: law failed_reply_withholds_replied: failedReplies < 1 || result == 0
// gdp: law no_remote_reply_withholds_replied: remoteReplied >= 1 || result == 0
// gdp: law recorded_reply_allows_replied: remoteReplied < 1 || failedReplies >= 1 || result == 1
export function shouldClaimReplied(remoteReplied: number, failedReplies: number): number {
  if (failedReplies >= 1) return 0
  if (remoteReplied < 1) return 0
  return 1
}

// shouldRetryConversation: must a tracked conversation be refreshed in this sync?
//   stagePending:   stage refresh has not yet succeeded since send or interruption.
//   replyPending:   a prior reply write failed and must be retried.
//   inRecentWindow: the conversation falls within the MAX_MESH_TRACKED window.
// gdp: law stage_pending_always_retried: stagePending < 1 || result == 1
// gdp: law reply_pending_always_retried: replyPending < 1 || result == 1
// gdp: law recent_window_refreshed: inRecentWindow < 1 || result == 1
// gdp: law settled_old_skipped: stagePending >= 1 || replyPending >= 1 || inRecentWindow >= 1 || result == 0
export function shouldRetryConversation(stagePending: number, replyPending: number, inRecentWindow: number): number {
  if (stagePending >= 1) return 1
  if (replyPending >= 1) return 1
  if (inRecentWindow >= 1) return 1
  return 0
}
