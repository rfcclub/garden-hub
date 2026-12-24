# Intent: saved workspace layouts (#182)

The owner wants to keep a useful agent-proposed panel layout across dashboard restarts, for
example blocked work beside agent status, each panel opening the matching built-in view.

- Off unless the owner configuration names a store file outside the session workspace.
- The owner previews a proposal (workspace, version, data sources, action IDs) and approves
  exactly the previewed digest. Agents cannot approve.
- The store keeps the layout reference and revision only. The page fetches current data.
- A layout restores only in its own workspace, is disabled when a source is no longer granted,
  and a rejected update keeps the last approved revision.
- Native panels and local navigation only; no HTML, scripts, URLs, file paths or shell.
- The decision rules are proven with gdp-wired in `tools/ghub-layout-rules.ts`.
