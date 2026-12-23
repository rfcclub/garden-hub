# Design

Reuse fetchRegistryList for the explicitly configured Unix socket. Add a read-only source to ghub-agents; prefer the live socket to a file of the same registry so stale file data cannot replace a live observation. Validate registry entries and use null last_seen because the list lacks heartbeat timestamps. Keep presence separate from normalized activity, with live mesh reachability taking precedence for the same registration. Explicit runtime activity is preserved when consistent with reachability; conflicting offline/online observations cannot establish current activity. Expose online as boolean or null; the Colony card labels it independently. No schedule or new service.

Match identical registration ids before session grouping. Retain online registrations before other rows when the response is capped.
