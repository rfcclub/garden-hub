# Tasks

- [x] SC-1, SC-2, SC-3: Add RED tests to `tools/ghub-agents.test.mjs` for unknown activity, socket GET, malformed/unavailable registry, and authenticated route; add presence label regression in `tools/ghub-dashboard-overview-ui.test.mjs`.
- [x] SC-1, SC-2: Implement socket adapter using existing read helper and separate reachability from activity in normalization and projection.
- [x] SC-3: Wire `agentRegistrySocket` and `GHUB_AGENT_REGISTRY_SOCKET` into dashboard startup, preserve authentication and label independent reachability in Colony, document operator config.
- [x] SC-1, SC-2, SC-3: Run tests, executable traceability, verify, Seal gate-plan and gate-code with formal required.
- [x] SC-1: Reproduce and repair the reviewer findings for matching registration ids and online priority under truncation.
