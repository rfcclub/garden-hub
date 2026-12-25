// Negative control: the shell forwards a path whose meaning changes when a URL
// parser resolves it, and answers a cross-site no-cors GET (no Origin, no
// client header), so the prover must report the path and shell-request laws
// as broken.
// gdp: law changed_path_refused: result != 1 || normalized < 1
// gdp: law unstable_path_refused: result != 1 || stable >= 1
export function pathStable(normalized: number, stable: number): number {
  return 1
}

// gdp: law foreign_host_refused: result != 1 || hostMatches >= 1
// gdp: law foreign_origin_refused: result != 1 || originPresent < 1 || originMatches >= 1
// gdp: law write_needs_origin: result != 1 || originPresent >= 1 || safeMethod >= 1
// gdp: law read_needs_client_header: result != 1 || originPresent >= 1 || safeMethod < 1 || clientHeader >= 1
export function shellRequestAllowed(originPresent: number, originMatches: number, clientHeader: number, hostMatches: number, safeMethod: number): number {
  if (originPresent >= 1) return originMatches >= 1 ? 1 : 0
  return 1
}
