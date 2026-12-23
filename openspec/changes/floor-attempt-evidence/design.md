# Design

Use the existing read-only view adapter with the dashboard repository allowlist and a shared observation time. Request only current rows from SQLite for the Floor. Project only the order identity, attempt state and lease/start evidence needed by the UI. Keep raw count null when the adapter cannot query or the repository allowlist is empty. The UI joins by order ID, retaining historical rows and independent legacy order information. Count execution only from the adapter's current-running predicate. No new write path or external service is introduced.
