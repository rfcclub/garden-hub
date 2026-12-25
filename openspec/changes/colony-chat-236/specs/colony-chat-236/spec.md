# colony-chat

## ADDED Requirements

### Requirement: A device pairs with a single-use expiring code
The hub SHALL issue a pairing code that works once, expires after ten minutes, and is stored only as a digest; the device exchanges it for its own token and the hub keeps only the token's digest.

#### Scenario: single use
- WHEN a code is redeemed a second time
- THEN the second attempt is refused with `code-used`

#### Scenario: expired code
- WHEN the code is older than ten minutes
- THEN redeeming it is refused with `code-expired`

#### Scenario: wrong codes are rate limited
- WHEN more wrong codes than the limit arrive in the window
- THEN further attempts are refused with `rate-limited` until the window passes

### Requirement: Each paired device can be revoked
The hub SHALL accept a device token only while the device is neither revoked nor expired, and the owner SHALL be able to revoke any device.

#### Scenario: revoked device
- WHEN the owner revokes a device
- THEN a request presenting its token is refused

### Requirement: One message can address several recipients
The hub SHALL send one message per recipient for a group or the whole colony and SHALL report a result for each recipient.

#### Scenario: group message
- WHEN the owner addresses several recipients at once
- THEN each recipient gets its own message and result

#### Scenario: colony message
- WHEN the owner addresses the whole colony
- THEN every configured peer other than the owner gets one message, bounded by the fan-out rule

### Requirement: Delivery state is honest
The hub SHALL show what really happened to each message: accepted, delivered, read, answered or unavailable; accepted is not delivered.

#### Scenario: accepted is not delivered
- WHEN a message is only stored in the mail store
- THEN its stage is `accepted` and it never claims delivered, read or answered

### Requirement: The private-network web view needs no token
The hub SHALL let the web view reached over the private network send as the owner without a token when the owner enables it, and SHALL refuse cross-site requests.

#### Scenario: cross-site refused
- WHEN a request carries a foreign Origin
- THEN it is refused with `invalid-origin`

### Requirement: Message text is bounded and retained locally
The hub SHALL keep message bodies only in the local mail store, bounded by size, age and count, and never in receipts, logs or events.

#### Scenario: retention prunes
- WHEN stored messages exceed the age or count bound
- THEN the oldest are removed from the mail store
