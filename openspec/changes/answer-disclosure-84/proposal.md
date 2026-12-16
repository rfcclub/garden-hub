# Proposal: answer-disclosure-84

Issue: rfcclub/garden-hub#84; scope decided in comment 7757842812.

## Why

Answering permission questions works through the transport host, but the static
session capability list and dashboard prose report answer as unsupported. The
session projection cannot know host configuration and must not guess it.

## What changes

Remove answer from the static unsupported list. Disclose its three host-derived
states on an authenticated transport read. The dashboard states that answer
capability is not reported there; it receives no bearer token. Interrupt,
changes and terminal remain unsupported in the session list.

## Impact

Transport host and dashboard route, session list, dashboard copy, README and
regression tests. This does not enable commands or change question handling.
