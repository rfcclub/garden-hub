## ADDED Requirements

### Requirement: SQLite instant in works output

For a stored TEXT timestamp that SQLite can parse, the works endpoint SHALL emit an ISO UTC timestamp representing the same SQLite instant used for keyset ordering. Non-TEXT values retain the existing null output even if SQLite can parse them for ordering.

#### Scenario: Offsetless timestamp on non UTC host
- **WHEN** a blocked row stores `2026-10-13T13:00:00` and the host timezone is America/Toronto
- **THEN** the JSON `updated_at` equals `2026-10-13T13:00:00.000Z` and the row is ordered by that instant.

#### Scenario: Explicit offsets and fractions
- **WHEN** blocked rows use explicit offsets or sub-millisecond fractions
- **THEN** each JSON `updated_at` equals SQLite's normalized UTC instant at millisecond precision.

#### Scenario: SQLite supported non ISO strings
- **WHEN** a string contains a time-only value or numeric Julian day accepted by SQLite
- **THEN** the JSON `updated_at` equals its SQLite sort instant, even if JavaScript previously returned null.

#### Scenario: Unparseable SQLite timestamps
- **WHEN** SQLite cannot parse a stored TEXT timestamp
- **THEN** the row sorts after dated rows and the prior JavaScript serialization fallback remains unchanged.

#### Scenario: Non TEXT SQLite parseable timestamp
- **WHEN** a stored BLOB contains timestamp bytes that SQLite can parse
- **THEN** the row is ordered by SQLite's instant and its JSON `updated_at` remains null.

#### Scenario: One-row pagination
- **WHEN** the works endpoint is walked with limit one
- **THEN** all rows appear once in sort order, with stored TEXT timestamps normalized as specified and non-TEXT output preserved.
