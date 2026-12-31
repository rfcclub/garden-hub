// Negative control: the member-at-send-time check is missing, so a message from
// the gap while a member was away is carried to them, and the prover must
// report non_member_never_carried as broken.
// gdp: law non_member_never_carried: result == 0 || wasMember >= 1
export function carryMessage(wasMember: number, received: number): number {
  if (received >= 1) return 0
  return 1
}
