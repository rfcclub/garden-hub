## ADDED Requirements

### Requirement: Two layers, documented and pinned

An unconfigured transport host SHALL be described by the README at both layers
— the function-level state and the HTTP-level refusal — and every transport
route SHALL be listed with the other dashboard routes.

#### Scenario: Function-level vocabulary
- **WHEN** a transport host is created without a state root or a token
- **THEN** `capabilities()` = `{ answer: "unsupported" }` and `listReceipts()` =
  `{ source: "unavailable", receipts: [] }`, and `listQuestions()` =
  `{ source: "unavailable", questions: [], dropped: 0, incomplete_reasons: [] }`

#### Scenario: HTTP-level refusal
- **WHEN** an unconfigured host receives `GET /api/transport/capabilities`,
  `GET /api/transport/questions` or `GET /api/transport/commands`
- **THEN** the response status = 503 and the body is
  `{ "error": "Transport commands unavailable" }`

#### Scenario: Routes listed with the other routes
- **WHEN** the README endpoints list is read
- **THEN** it contains `GET /api/transport/capabilities`,
  `GET /api/transport/questions`, `GET /api/transport/commands`,
  `GET /api/transport/commands/<id>` and `POST /api/transport/commands`

#### Scenario: The two vocabularies are named as a decision
- **WHEN** the README transport section is read
- **THEN** it states that `capabilities()` keeps `unsupported`, that the reads
  report `source: "unavailable"`, and that the HTTP layer keeps its 503
