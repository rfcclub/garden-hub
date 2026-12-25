// The delivery-stage rule of the Mesh transport (#236): what stage a message
// sent over Colony Mesh may claim from the events the Mesh conversation
// recorded. ghub-mesh-transport.mjs imports this function, so the code
// gdp-wired proves is the code that runs (Node 24+ strips the types).
//
// Every flag argument: >= 1 means true.
//   accepted:  Mesh accepted the message (a conversation exists).
//   delivered: the recipient's endpoint reported `delivered`.
//   visible:   the recipient reported `visible` (the agent read it).
//   replied:   the recipient reported `replied` with an answer.
//   failed:    the conversation recorded `failed` or `delivery_failed`.
// result: 0 = accepted, 1 = delivered, 2 = read, 3 = answered,
//         4 = unavailable. Accepted is not delivered: only a recorded event
//         raises the stage, and an answer requires a reply.
// gdp: law accepted_is_not_delivered: result <= 0 || result == 4 || delivered >= 1 || visible >= 1 || replied >= 1
// gdp: law delivered_needs_evidence: result != 1 || delivered >= 1 || visible >= 1 || replied >= 1
// gdp: law read_needs_visible: result != 2 || visible >= 1
// gdp: law answered_needs_reply: result != 3 || replied >= 1
// gdp: law unavailable_needs_failure: result != 4 || failed >= 1
// gdp: law reply_wins: replied < 1 || result == 3
// gdp: law failure_is_not_answered: failed < 1 || replied >= 1 || visible >= 1 || delivered >= 1 || result == 4
// gdp: law no_evidence_is_accepted: accepted >= 1 || delivered >= 1 || visible >= 1 || replied >= 1 || failed >= 1 || result == 0
export function meshStage(accepted: number, delivered: number, visible: number, replied: number, failed: number): number {
  if (replied >= 1) return 3
  if (visible >= 1) return 2
  if (delivered >= 1) return 1
  if (failed >= 1) return 4
  if (accepted >= 1) return 0
  return 0
}
