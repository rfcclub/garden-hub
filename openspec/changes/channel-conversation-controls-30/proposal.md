# Proposal: conversation and model controls for a messaging channel

Implement the approved issue 30 intent as a local, channel-facing controller. It
parses operator text into conversation and model controls, performs the stated
operation through an injected runtime, and reports the outcome it actually
observed. A channel acknowledgement is never treated as proof of completion.

## Scope

In scope: `/compact`, `/new`, `/wrapup` and `/wrap-up`, `/summary`, `/model` and
`/think` parsing, authorization, admission, persistence and reporting of
outcomes in `tools/ghub-channel-controls.mjs`.

Out of scope: live activation in a real chat, platform-specific menu
installation, the wrap-up and compaction implementations themselves (supplied by
the injecting runtime), and account-level model availability verification.
