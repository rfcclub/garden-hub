// Negative control for Mesh mail sync rules (#254): claims `replied` even when
// a reply record write failed to persist locally. Must be refused by gdp-wired.

// gdp: law failed_reply_withholds_replied: failedReplies < 1 || result == 0
// gdp: law no_remote_reply_withholds_replied: remoteReplied >= 1 || result == 0
// gdp: law recorded_reply_allows_replied: remoteReplied < 1 || failedReplies >= 1 || result == 1
export function shouldClaimReplied(remoteReplied: number, failedReplies: number): number {
  if (remoteReplied < 1) return 0
  if (failedReplies >= 999) return 0
  return 1
}
