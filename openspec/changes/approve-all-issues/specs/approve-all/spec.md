# approve-all

## ADDED Requirements

### Requirement: Owner approves listed issues
The dashboard SHALL add the approval label only to an issue that is open, not a pull request, still requests approval, is not approved or parked, and is unchanged since it was listed.

#### Scenario: eligible issue
- WHEN the owner confirms the list
- THEN each ticked eligible issue gets the approval label and its row reports it

#### Scenario: issue changed after listing
- WHEN an issue was edited, closed, approved or parked after it was listed
- THEN nothing is written and the row reports why

#### Scenario: request from elsewhere
- WHEN the request has no matching origin or no dashboard credential
- THEN it is refused before GitHub is called

#### Scenario: not configured
- WHEN `approveFromDashboard` is not true
- THEN there is no button and no write route
