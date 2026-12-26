# Garden Hub

[![test](https://github.com/rfcclub/garden-hub/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/rfcclub/garden-hub/actions/workflows/test.yml)
[![android](https://github.com/rfcclub/garden-hub/actions/workflows/android.yml/badge.svg?branch=main)](https://github.com/rfcclub/garden-hub/actions/workflows/android.yml)

<img src="docs/assets/banner.svg" alt="Garden Hub: a local-first control plane for coding agents working side by side" width="100%">

A small, local-first control plane for people who run several coding agents side by side. It has four independent parts, all plain Node.js with no runtime dependencies:

- **`tools/ghub-log.mjs`** - an append-only JSONL event log (`emit` and `tail`), one file per month, with a validated schema.
- **`tools/ghub-mcp-server.mjs`** - a local stdio MCP server for two jobs: durable threaded messages between named peers, and GitHub pull request handoff (watch, create, poll, review, merge).
- **`tools/ghub-dashboard.mjs`** - a local-first dashboard that reads the event log and work database and provides authenticated write surfaces, configured by a JSON allowlist file.
- **`extensions/garden-hub-wake.mjs`** - an opt-in wake-up bridge so a client can notice a new inbox message.

See [INSTALL.md](INSTALL.md) for setup, [docs/channel-wake.md](docs/channel-wake.md) for the wake protocol, and the [code and change-record guide](docs/code-and-change-guide.md) for module boundaries and OpenSpec records.

## Part of ANIMA

Garden Hub is a companion tool of [ANIMA](https://github.com/rfcclub/anima), a multi-agent runtime with an issue-to-pull-request-to-merge workflow. It is usable on its own with any MCP-capable coding client.

## Documentation

- [Event log and collaboration MCP](docs/collaboration.md): client registration, GitHub App identity, commit identity, pull request safety.
- [Dashboard](docs/dashboard.md): first run, configuration, remote access, endpoints, running it as a service.
- [Sessions](docs/sessions.md): read-only session views.
- [Workbench, transport and channel controls](docs/workbench.md).
- [Tests](docs/testing.md).
- [Install](INSTALL.md), [wake protocol](docs/channel-wake.md) and the [code and change-record guide](docs/code-and-change-guide.md).
