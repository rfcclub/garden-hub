# Implementation Plan

### Task 1 (SC-1): Confirmed creation
- [ ] RED: OP-215-1 uses a synthetic Unix socket and calls MCP pr_create with a configured app and canonical PR response. Assert one POST /activity with pr_opened, working, repo and pr; assert no token or caller fields.
- [ ] GREEN: add tools/ghub-mcp-activity.mjs using node:http request with socketPath and fixed path; call from pr_create on success after checking the returned repository.

### Task 2 (SC-2): Confirmed merge
- [ ] RED: OP-215-2 tests guarded merge and exact same-token repository GET for matching head, merged flag and valid merge SHA; negative cases omit/mismatch evidence.
- [ ] GREEN: extend tools/ghub-mcp-github.mjs to read merge evidence after a successful gh merge and return it through an optional callback. Wire tools/ghub-mcp-server.mjs to project verified evidence to merged/completed. Preserve merge result.

### Task 3 (SC-3): Optional delivery
- [ ] RED: OP-215-3 checks failed operation and rejected/unavailable sidecar preserve the original tool outcome.
- [ ] GREEN: explicit MESH_SIDECAR_SOCKET, bounded timeout, no fallback, no retry, generic failure suppressed. Document opt-in docs/collaboration.md.
- [ ] Verify focused tests, GDP controls, Orca mapping, Seal gate-code and publish guard.
