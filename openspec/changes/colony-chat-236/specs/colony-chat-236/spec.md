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

### Requirement: The pairing QR code and its text carry the hub address
The pairing QR code and the text shown beside it SHALL carry the single-use code and the hub address as `ghub:pair:<code>@<address>`. The bare code and `ghub:pair:<code>` SHALL keep working. The QR encoder SHALL use the smallest of versions 2 to 5 that holds the payload and refuse a longer one. A client SHALL accept an address only when it is http or https without user info, query or fragment, with trailing slashes removed, and SHALL NOT follow redirects. Plain HTTP SHALL be allowed only to loopback and private hosts (including 100.64.0.0/10 and fc00::/7); every other host SHALL need HTTPS.

#### Scenario: scanned address is confirmed first
- WHEN a client reads a payload whose address differs from its current hub
- THEN the address is shown and the code is sent only after the user confirms

#### Scenario: changing the address forgets the device
- WHEN the hub address changes
- THEN the device token and cached page state are forgotten, replies still in flight are dropped, and the token is never sent to the new address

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

### Requirement: The hub has its own registered Mesh identity
The hub SHALL join Colony Mesh under its own registered identity and SHALL send every chat message as itself, never through an agent's sidecar or credential.

#### Scenario: hub sends as itself
- WHEN the hub sends a chat message over the Mesh
- THEN the sender is the hub's own Mesh ID and the message names the hub as its origin

### Requirement: Messages travel through the existing Mesh
The hub SHALL deliver chat messages through the existing Colony Mesh and SHALL claim `delivered`, `read` or `answered` only from the conversation's recorded events, never from Mesh acceptance alone.

#### Scenario: accepted is still not delivered
- WHEN Mesh accepted a message but the recipient reported no event
- THEN its stage is `accepted`, and only a recorded report raises it

#### Scenario: recorded events raise the stage
- WHEN the recipient reported delivered, visible and replied
- THEN the stage is `delivered`, `read` and `answered` in turn, and the reply is stored in the thread

### Requirement: Inbound Mesh evidence is authenticated
The hub SHALL accept an inbound Mesh item as evidence only when Mesh wrote its verified sender line, and SHALL let the owner answer that sender over the Mesh.

#### Scenario: inbound item is recorded
- WHEN the Mesh inbox carries an item with a verified sender line
- THEN it is recorded in the mail store and its sender becomes addressable

#### Scenario: unverified frame is refused
- WHEN a frame carries no verified sender line
- THEN it is refused and no message is recorded

### Requirement: A desktop client runs on Windows and macOS from one source
The hub's paired-device bridge SHALL back a desktop client host that serves the client page on loopback and forwards only the mail routes the proven client rule allows, keeping the device token in the operating system's secure storage and never in the page.

#### Scenario: desktop client pairs and sends
- WHEN the desktop client pairs with a hub code and then sends a message
- THEN the token is stored in secure storage, never reaches the page, and the message is accepted

#### Scenario: desktop client refuses owner-only routes
- WHEN the page asks the desktop host for a pairing management route
- THEN the shell refuses it and nothing reaches the hub

### Requirement: An Android client is a first-class client
The Android app SHALL load the shared client page from its own assets, keep its device token in Android Keystore-backed encrypted storage, and forward only the routes the proven client rule allows.

#### Scenario: android client keeps the token encrypted
- WHEN the Android client pairs with a hub code
- THEN the token is stored in EncryptedSharedPreferences and stripped from the response the page sees

### Requirement: A client talks only to a private or secure hub
The client shells SHALL refuse a public hub reached over plain HTTP, allowing https anywhere and plain HTTP only to loopback or a private-network host.

#### Scenario: public plain-http hub refused
- WHEN the configured hub URL is a public host over plain HTTP
- THEN the client refuses it before any request is made
