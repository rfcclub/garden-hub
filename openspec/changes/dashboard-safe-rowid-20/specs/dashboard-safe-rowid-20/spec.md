# Works safe rowid pagination specification

## ADDED Requirements

### Requirement: Exclude unsafe rowids before page selection

The works endpoint SHALL exclude rows with SQLite rowids outside the inclusive JavaScript safe-integer range before the query limit is applied.

#### Scenario: A readable mixed source stays available

- **WHEN** a readable database contains blocked rows with both safe and positive or negative unsafe rowids
- **THEN** the response source equals `available` and only the safe blocked rows appear

#### Scenario: A readable source contains no eligible rows

- **WHEN** every blocked row has an unsafe rowid
- **THEN** the response source equals `available`, works equals an empty array, and next equals null

### Requirement: Preserve safe keyset paging

The endpoint SHALL keep the existing timestamp, issue and rowid ordering and numeric cursor format for eligible rows without clamping rowids.

#### Scenario: Boundary rows and equal keys remain reachable

- **WHEN** unchanged rows at safe boundaries ±9007199254740991 share issue and timestamp keys and the source also has adjacent unsafe rowids ±9007199254740992
- **THEN** walking one-row and multi-row pages returns each eligible row exactly once in keyset order

#### Scenario: Null timestamp rows remain reachable

- **WHEN** safe and unsafe rows have null timestamps
- **THEN** a paginated walk reaches each safe null-timestamp row exactly once after the dated rows

#### Scenario: An existing safe numeric cursor still works

- **WHEN** a cursor encoded before the change has a safe numeric rowid, issue and instant
- **THEN** the endpoint accepts the cursor and returns the next eligible rows in the existing order

### Requirement: Preserve failure reporting for unreadable sources

The endpoint SHALL keep reporting a source as unavailable if the underlying database cannot be read.

#### Scenario: The database is unreadable

- **WHEN** the database path refers to a non-SQLite file
- **THEN** the response source equals `unavailable` and works equals an empty array

### Requirement: State the exclusion

The endpoint documentation SHALL state that out-of-range rowids are omitted from the available works view.

#### Scenario: A reader checks the works endpoint documentation

- **WHEN** the reader consults the README works endpoint section
- **THEN** it describes the inclusive safe rowid range and explains that rows outside it are omitted
