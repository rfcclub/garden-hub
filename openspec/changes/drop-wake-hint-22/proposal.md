# Proposal: best-effort dropped wake hints

Implement the approved issue 22 contract as a local producer only. It writes private, minimal, no-clobber hints for supported recipients and does not read or delete hints on a receiver's behalf. A hint may be missed and is not proof of delivery.
