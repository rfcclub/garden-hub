// Negative control: a file that a message already holds can be bound again, and
// a full quota removes the newest file first, so the prover must report both
// bind_once and older_goes_first_b as broken.
// gdp: law bind_once: result == 0 || boundCount < 1
export function attachmentBindable(boundCount: number): number {
  return 1
}

// gdp: law older_goes_first_b: result == 0 || createdB < createdA
export function evictFirst(createdA: number, createdB: number): number {
  if (createdA >= createdB) return 0
  return 1
}

// Negative control: an inbound message may take a file another message holds.
// gdp: law inbound_binds_once: result == 0 || heldByOther < 1
export function inboundBind(heldByOther: number, heldBySame: number): number {
  return 1
}
