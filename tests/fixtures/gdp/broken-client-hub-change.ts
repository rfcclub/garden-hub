// Negative control: the shell keeps the device token when the hub address
// changes and delivers a reply that came from another hub, so the prover must
// report changed_address_forgets_token and other_hub_reply_dropped as broken.
// gdp: law changed_address_forgets_token: changed < 1 || result == 0
export function hubChangeKeepsToken(changed: number): number {
  return 1
}

// gdp: law other_hub_reply_dropped: result != 1 || sameHub >= 1
export function replyDelivered(sameHub: number): number {
  return 1
}
