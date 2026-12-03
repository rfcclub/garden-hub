## ADDED Requirements

### Requirement: Isolate stdio handler failures
The transport SHALL handle synchronous throws and asynchronous rejections per member without
exposing the thrown message or request parameters.

#### Scenario: Malformed initialize in a batch
- **WHEN** a batch contains a malformed initialize request between two valid requests
- **THEN** the process remains available and the responses contain all three ids in input order,
  with a generic error for the invalid request and no parameter text in output

#### Scenario: Handler failures in a batch
- **WHEN** batch members include a synchronous throw, an asynchronous rejection, successful
  requests and throwing or rejecting notifications
- **THEN** responses contain only request ids in input order, each failure has a generic error,
  and no exception marker or notification response appears in output

#### Scenario: Handler failure in a single request
- **WHEN** a single request throws or rejects before a following request
- **THEN** the failure produces its generic response and the following request is answered
