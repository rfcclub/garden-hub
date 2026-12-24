// The decision rules of saved workspace layouts (#182). ghub-workspace-layouts.mjs imports these
// functions, so the code gdp-wired proves is the code that runs (Node 24+ strips the types).
//
// Every argument is a flag: >= 1 means true.
//
// layoutShows: may a saved layout be shown on this read?
//   matches: the saved entry belongs to the workspace this server reads.
//   valid:   the saved entry still passes the current schema and bounds.
//   granted: every data source it names is still granted by the owner configuration.
//   result:  1 = show it, 0 = show the built-in views only.
// gdp: law shows_only_matching: result == 0 || matches >= 1
// gdp: law shows_only_valid: result == 0 || valid >= 1
// gdp: law shows_only_granted: result == 0 || granted >= 1
// gdp: law intact_is_shown: matches < 1 || valid < 1 || granted < 1 || result == 1
export function layoutShows(matches: number, valid: number, granted: number): number {
  if (matches < 1) return 0
  if (valid < 1) return 0
  if (granted < 1) return 0
  return 1
}

// layoutReplaces: may an approval replace the saved revision?
//   owner:    the request carries the owner's credential.
//   valid:    the proposal passes schema, bounds, bindings and capabilities.
//   previewed: the approval names the digest of exactly this proposal, so what the owner saw is what is saved.
//   result:   1 = save it as the next revision, 0 = keep the last approved revision.
// gdp: law replaces_only_for_owner: result == 0 || owner >= 1
// gdp: law replaces_only_valid: result == 0 || valid >= 1
// gdp: law replaces_only_as_previewed: result == 0 || previewed >= 1
// gdp: law approved_replaces: owner < 1 || valid < 1 || previewed < 1 || result == 1
export function layoutReplaces(owner: number, valid: number, previewed: number): number {
  if (owner < 1) return 0
  if (valid < 1) return 0
  if (previewed < 1) return 0
  return 1
}
