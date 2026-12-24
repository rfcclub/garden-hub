# Design

Use dashboard JSON settings approvalLabels (object with requested and approved or null), intentPath (literal path or a single {change} segment or null), and the existing work DB option. Validate paths as bounded repository-relative segments, escape literals, retain unique changed file and exact-head checks. A null option explicitly disables its source; omitted options retain current defaults. Expose capability booleans on the existing repository scope response. The client hides only the corresponding panels, not independent agents or GitHub. Existing API error behavior remains.

Test HTTP projection, disabled lookups and DOM visibility, then run an isolated Linux CI smoke with a GitHub token and no companion repositories.
