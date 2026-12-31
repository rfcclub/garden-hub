// Negative control: the end of a stay is ignored, so a reply written while a
// member was away counts them as in the room, and the prover must report
// after_leaving_is_away as broken.
// gdp: law after_leaving_is_away: left < 0 || wrote < left || result == 0
export function inRoomAt(joined: number, left: number, wrote: number): number {
  if (wrote < joined) return 0
  return 1
}
