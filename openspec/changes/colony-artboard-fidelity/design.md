# Design

Match the supplied artboard's dark, compact 7:3 composition. Reuse the existing DOM projection and safe links, with one repository orbit per configured repository. Keep order cards keyed by order ID inside reviewer groups keyed by assignee. A group is not an authoritative reviewer roster. Keep approval availability and missing activity explicit. Use the artwork's sphere and orbital motion, on by default with a button that turns it off. Preserve detailed navigation and responsive layout. Verify with existing DOM tests, a targeted regression, and a browser screenshot.

Show at most six numbered queue references with a "+N more" count (the owner's artboard shows six) and stable avatar groups for both lanes. A repository reads as idle only with complete attempt evidence, otherwise as unknown. A review verdict is dropped after 150 seconds, and a pull request without a current verdict is marked unknown. Independent timers update work every five seconds, CLI every ten, and GitHub every sixty. Animate verified execution and lane moves, animate by default with a button that turns motion off. Worker roster provenance is a separately timestamped configuration observation.

Polish orbital visualization with a rotating luminous arc, unshaded point globe, evenly phased satellite labels and animated verified-execution avatar rings. The motion button stops all animation.
