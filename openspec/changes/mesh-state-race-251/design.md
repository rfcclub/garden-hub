## Architecture
Serialize sync invocations using a promise queue. Reload state after the inbox poll so newly sent messages are available for reply matching. Persist inbox changes before stage lookups. After each successful stage lookup, reload the latest state and commit only the observation for the matching conversation, synchronously. Receipt operations and outbound network calls remain independent.

## Test strategy
Use a controlled promise barrier in a temporary mail directory, send during inbox polling and assert persisted conversation linkage and later evidence.
