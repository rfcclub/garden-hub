# Intent: Direct registry presence

Part of #217. Provide live reachability evidence from the existing local mesh registry without an additional producer or timer. Keep reachability independent from activity.

## Success Criteria

- Read the explicitly configured local registry socket using GET /list only. Missing or malformed sources report incomplete coverage.
- Online without activity reports unknown, explicitly idle remains idle, and offline remains offline. Keep independent registrations distinct and show reachability separately in the UI.
- Preserve authenticated dashboard access and existing file/runtime adapters.

## Non-Goals

Activity ingestion, cross-source identity inference, and new agent timers.

## Intent Approval

Status: APPROVED

Approved by: delegated issue approval for a bounded #217 slice.
