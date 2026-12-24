# Design

The MCP server calls an optional reporter only after successful repository operations. Existing App token and merge eligibility remain authoritative. A post-merge read with the same App token confirms merged=true, matching PR number, repository and head, and a valid merge SHA. The host projects the confirmed reference to the sidecar's existing POST /activity contract. Explicit MESH_SIDECAR_SOCKET binds the session; no discovery or remote URL. Node HTTP uses the Unix socket, a bounded request timeout, and consumes only the status. The sidecar owns sequence and heartbeat. Failed reporting is best effort and does not fail a successful write.

Tests use a synthetic socket and mocked GitHub results, exercising the normal MCP entrypoint and negative evidence. No new state machine; the existing GDP laws and negative controls remain in CI.
