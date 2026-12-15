# Spec: event-log-contract-72

Issue: #72.

Ceiling resolved on the issue: 4096 bytes of the serialized UTF-8 line, the
newline delimiter not counted — the same thing the readers measure today (a
4096-byte line is returned, a 4097-byte line is not). It is defined once and
shared by the writer, the pre-flight check and every reader; it describes
current behaviour and may change later by changing that one constant.

## ADDED Requirements

### Requirement: One ceiling on the serialized event line

The event log SHALL define exactly one ceiling of 4096 bytes on the serialized
UTF-8 JSON line of an event, with the newline delimiter not counted, and MUST
measure it with the same serializer in the writer, the pre-flight check and
every reader. The ceiling MUST be a byte count, never a character count.

#### Scenario: EVL-001 an ASCII line at the ceiling is accepted and one byte more is rejected
- **WHEN** an event is serialized to exactly 4096 UTF-8 bytes without its newline, and the same event one payload byte later is 4097 bytes
- **THEN** the 4096-byte event is accepted and returned by every reader (records = 1, unreadable = 0) and the 4097-byte event is rejected at write time and, if it is in the store already, counted as dropped by every reader (records = 0, dropped > 0)

#### Scenario: EVL-002 a multi-byte payload reaches the ceiling by bytes, not characters
- **WHEN** the payload is filled with 3-byte characters until the serialized line is exactly 4096 bytes, and then one character more
- **THEN** the line at 4096 bytes is accepted and the next one (over 4096 bytes, far fewer than 4096 characters) is rejected, so a character-count assumption cannot pass as a byte-count guarantee

#### Scenario: EVL-003 the newline delimiter is outside the ceiling
- **WHEN** a record's serialized bytes are exactly 4096 and its terminating newline adds a 4097th byte on disk
- **THEN** the record is accepted and returned, matching what the readers measure today (`parseLines` and `pageEvents` compare the line without the delimiter)

### Requirement: Write-time rejection before the caller commits its own effect

`appendEvent` SHALL validate and reject an event whose serialized line exceeds
the ceiling, and MUST write nothing when it rejects. The rejection MUST land
before the caller's own business effect is committed, or as part of the same
commit; a pre-flight check using the same schema rule and the same serializer
SHOULD let a caller refuse first, and `appendEvent` MUST still reject on its
own because a caller can skip the pre-flight or mutate the object after it.
The error MUST name the serialized size and the limit and MUST NOT echo the
payload.

#### Scenario: EVL-004 append rejects an over-limit event and writes no bytes
- **WHEN** `appendEvent` is called with an event whose serialized line is one byte over the ceiling
- **THEN** it throws, the error message contains the serialized size and the limit, the message does not contain the payload text, and the store directory contains no file

#### Scenario: EVL-005 pre-flight and append agree, including a mutation between them
- **WHEN** the same event is measured by the pre-flight check and then passed to `appendEvent`, and again when the payload is enlarged after the pre-flight returned
- **THEN** the pre-flight verdict equals what `appendEvent` does in both cases, and the mutated event is rejected by `appendEvent` with nothing written

#### Scenario: EVL-006 the rejection message never carries the payload
- **WHEN** an over-limit event carries a distinctive marker string in its payload
- **THEN** the thrown message matches the ceiling and the byte count and does not contain the marker

### Requirement: Every reader agrees on what a valid record is

The bounded readers (`parseLines` behind the tail reader, `pageEvents`) and the
detailed reader (`readEventsDetailed`, and therefore `readEvents`) SHALL apply
the same schema validation and the same per-record ceiling, and the detailed
reader MUST report a count of what it did not return instead of certifying
completeness.

#### Scenario: EVL-007 three read paths agree on a mixed store
- **WHEN** the store holds one valid `HEARTBEAT`, one line that is valid JSON but schema-invalid, and one oversized record
- **THEN** all three paths report one valid record and two records not returned, and none of them returns the schema-invalid or the oversized record

#### Scenario: EVL-008 the CLI tail reports the count instead of printing unvalidated lines
- **WHEN** `ghub-log tail` runs over that store
- **THEN** stdout contains only validated records (1 line, not 3), stderr is non-empty with the count and the reason, and the CLI does not silently certify completeness

### Requirement: The paged path can report a loss, with a reason, across pages

`pageEvents` SHALL return a field that carries how many records in the scanned
range were dropped and why, and the cursor MUST carry that cause and count
across a page boundary so that a record spanning pages is counted once. The
reason MUST distinguish an oversized record (a known bad record) from an
unfinished trailing write (a record still being appended). `/api/events` SHALL
surface that state instead of an unconditional available-with-no-loss answer.

#### Scenario: EVL-009 a dropped record in the range is reported with its reason
- **WHEN** `pageEvents` scans a range that contains an oversized record and a schema-invalid one
- **THEN** the result contains a non-zero dropped count, the reason distinguishes oversized from invalid, and `scannedBytes` still covers every byte of the range

#### Scenario: EVL-010 unfinished trailing write and oversized record stay distinguishable
- **WHEN** one store ends in a line with no terminating newline and another holds a line longer than the ceiling
- **THEN** the first reports an unfinished-write cause and the second reports an oversized-record cause, not one anonymous skip flag

#### Scenario: EVL-011 a record that spans a page boundary is counted once
- **WHEN** the page budget is small enough that one record's bytes are read across two pages
- **THEN** the record is counted exactly once in the dropped count of the page sequence, not once per page

#### Scenario: EVL-012 a page cut short is not indistinguishable from an empty range
- **WHEN** `pageEvents` is given a `maxBytes` too small to hold a single record
- **THEN** the result says the range was cut short (a reason and a count) instead of returning zero events with only a cursor and `scannedBytes`

#### Scenario: EVL-013 the events endpoint reports the loss it scanned
- **WHEN** the dashboard serves `/api/events` over a store with dropped records
- **THEN** the response carries the dropped count and the reason next to `events` and `next`, and does not report the range as complete

### Requirement: A total-bytes bound for the detailed read path

`readEventsDetailed` SHALL have its own total-bytes bound, independent of the
per-record ceiling, so that its peak memory does not follow the size of the
store. Reaching that bound MUST mark the result incomplete and say so, never
truncate silently. The existing per-record read bounds and the source of each
reader MUST stay as they are.

#### Scenario: EVL-014 the total bound stops the detailed read and says so
- **WHEN** the store is larger than the detailed path's total-bytes bound
- **THEN** the result carries an incomplete marker (a count or reason) and the number of records it did not read, rather than an unqualified record list

#### Scenario: EVL-015 a per-record oversize is not reported as a total-bound truncation
- **WHEN** a small store holds one oversized record and the total bound is not reached
- **THEN** the result reports a dropped record with the oversized cause and no truncation

#### Scenario: EVL-020 a bound smaller than one record still marks the read incomplete
- **WHEN** the newest record alone is larger than `maxTotalBytes`
- **THEN** the record is still returned whole, the result is marked incomplete (the `truncated` reason and an `overBound` marker), and `dropped.truncated` stays the count of records the bound withheld, so the count is not inflated by a record the caller received

### Requirement: No reader follows a link or reads a non-regular file

Every reader SHALL open a log-named entry only after proving it is a regular file: `lstat` before the open and `O_NOFOLLOW` on the open itself, with an `fstat` on what was opened, so a link planted in the store cannot become a read and a race that swaps the name between two checks is refused by the next one. A log-named entry that is not a regular file MUST NOT be read and MUST be reported by every reader: skipping it silently would certify a read that left part of the store out. A log that is simply gone when the reader reaches it is neither read nor counted as an omission.

#### Scenario: EVL-021 the detailed reader does not follow a link and reports what it did not read
- **WHEN** the store holds a legitimate log, a link named like a monthly log that points at another legitimate log, and a directory with a log name
- **THEN** `readEventsDetailed` (and `readEvents` and `tailEvents` on it) returns only the records of the real log, counts both entries in `dropped.not_regular`, and names `not-regular-file` in `incomplete_reasons`; a link planted in place of a log read a moment ago is not read either, and a log that is simply gone is not an omission

#### Scenario: EVL-022 the paged reader does not follow a link and reports what it did not read
- **WHEN** `pageEvents` scans a store that holds a link or a non-regular entry with a log name, and when a log the sequence has not read yet is swapped for a link between two pages
- **THEN** the link is never read, the entry is counted in `dropped` with the `not-regular-file` reason, and the page sequence still terminates

### Requirement: Historical records are counted, never repaired

Existing oversized or schema-invalid records SHALL be counted and surfaced by
every read path, and no file MUST be rewritten, truncated or deleted to make a
read succeed.

#### Scenario: EVL-016 the source file is unchanged after a read
- **WHEN** any read path (tail reader, `pageEvents`, `readEventsDetailed`, CLI tail) runs over a store that contains dropped records
- **THEN** the bytes of the source file before and after the read are identical

#### Scenario: EVL-017 a session whose only record was dropped has no row
- **WHEN** the only record of a session is a dropped line
- **THEN** the sessions page has no row for that session and carries a page-level reason instead of inventing a session

#### Scenario: EVL-018 a dropped line with no validatable session id is not turned into a row
- **WHEN** the dropped line has no usable session identifier
- **THEN** no `unknown` row is synthesised from it, and the page-level reason names the loss

### Requirement: No unvalidated surface is presented as confirmed events

Any path that returns unvalidated records SHALL be named as a forensic reader
and SHALL carry its own resource bound; `readEvents`, `tailEvents`, the CLI
`tail` and `/api/events` MUST NOT present unvalidated or oversized records as
confirmed events.

#### Scenario: EVL-019 readEvents no longer returns records the bounded readers reject
- **WHEN** `readEvents` (and `tailEvents` built on it) runs over the mixed store of EVL-007
- **THEN** it returns only the validated record, the count it withheld is available from `readEventsDetailed`, and no existing caller receives the schema-invalid or oversized record as an event
