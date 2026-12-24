# Intent: Approve all from the dashboard

## Problem
Approving waiting issues means opening each one on GitHub. With dozens waiting, the owner does not do it and work stalls.

## Desired Outcome
The owner approves every waiting issue from the dashboard with one action, after seeing the list and unticking any to hold back.

## Non-goals
Approving pull requests, automatic approval, or any other GitHub write.

## Success Criteria
- Off by default; the dashboard stays read-only unless configured.
- Only an open issue that still asks for approval, is not parked and has not changed since it was listed gets the label.
- A page on another origin or a request without the dashboard credential writes nothing.
- The decision rule is proven with gdp-wired, with a broken variant refused.
