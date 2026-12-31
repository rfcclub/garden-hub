// Negative control: an already delivered message is delivered again, and the
// prover must report one_delivery_per_message_and_member as broken.
// gdp: law one_delivery_per_message_and_member: result == 0 || delivered < 1
export function mayDeliver(delivered: number): number {
  return 1
}
