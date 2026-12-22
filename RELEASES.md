# Garden Hub 0.1.0

This is a historical release-kit record, not a description of every feature in
current development. The test observations below describe the kit exercised at
that time; consult [README.md](README.md) and [INSTALL.md](INSTALL.md) for the
current checkout. This record does not establish that a release was published.

First installable release kit. This file is the release record: what the kit
contains, what was tested, how to upgrade and roll back, and what is not
shipped. It describes the artifacts this repository builds; it does not claim a
publish has happened. Publishing — creating the `v0.1.0` tag and attaching the
artifacts to a release — is a **separately authorized** action performed after
this record is reviewed.

## Artifacts

Build them from a clean checkout of the tagged commit with:

```sh
npm run release          # node tools/release-kit-cli.mjs
```

The builder refuses a dirty tree, so the archive always matches committed
bytes. It writes into `.release-out/` (untracked) and prints:

| Artifact | Purpose |
| --- | --- |
| `garden-hub-0.1.0.tar.gz` | The kit: every tracked file, plus the manifest and `SHASUMS.txt` |
| `garden-hub-0.1.0.manifest.json` | Version, and the size and SHA-256 of every file in the kit |
| `SHASUMS.txt` | The SHA-256 of the archive itself, for the sender to relay |

The kit is byte-reproducible: member mtimes are pinned to the epoch, member
modes come from the git index (`100644`/`100755`) rather than the worktree, directory
modes are normalized, tar owner and group are normalized to `0`, and the gzip
member is written with `gzip -n` so it carries no build timestamp. Two builds of
the same commit produce the same SHA-256 — on any builder, whatever its umask —
and the release action records that digest.

Only regular tracked files are shipped. The builder rejects a tracked symlink or
special file, because extracting such an entry would publish the link target's
bytes (possibly from outside the repository) as ordinary kit content.

Supported platforms, prerequisites, configuration and installation steps live
in [INSTALL.md](INSTALL.md) and the dashboard
[first-run section](docs/dashboard.md#first-run-on-a-clean-install). This record does
not repeat them.

## Tested

Built and exercised on macOS arm64 with Node 26.5.0.

- `node --test tools/release-kit.test.mjs` — RELEASE-1 through RELEASE-10 pass,
  including byte-reproducibility across a gzip-second boundary and across build
  umasks (`022` vs `077`), preservation of the tracked executable bit,
  dash-leading and non-ASCII tracked names (archived, never parsed as tar
  options), rejection of tracked symlinks, the dirty-tree scope, and the shipped
  `SHASUMS.txt`.
- Clean install: the archive was extracted into an empty directory and
  `shasum -a 256 -c SHASUMS.txt` reported `OK` for every file. Tracked
  executables (`tools/ghub-log.mjs`, `tools/service/ghub-service.sh`) extracted
  as `0755`.
- Dashboard launch from the extracted kit: the server bound, printed its ready
  line, and `GET /api/events` returned `200`. With no work database,
  `GET /api/works` returned `source: "unavailable"` with no error text, as
  documented. The dashboard was reached over a Unix socket in this environment
  because the test host denies TCP loopback binds; the HTTP handling is the same
  code path, but a loopback TCP bind was not itself verified here.

The MCP server, dashboard and channel-wake suites are run by `npm test` on the
tagged commit; their results are recorded with the release action.

## Upgrade

1. Keep the previous installation directory; do not delete it.
2. Extract the new kit into a **new** directory.
3. Verify it with `shasum -a 256 -c SHASUMS.txt`.
4. Point the client registration and the dashboard command at the new
   directory, then restart or resume the affected client session.
5. Keep inbox state outside the install directory so replacing the directory
   never touches mail or the work database.

## Rollback

Point the client registration and the dashboard command back at the previous
directory and restart the client. Inbox state, the event log and the work
database live outside the install directory and are unaffected. Removing a
configuration file entry does not reconfigure an already-running MCP process; a
restart is required.

## Known limitations

- **Not published anywhere.** No npm package, binary distribution, or hosted
  endpoint exists. Install from the built archive only.
- **Platforms:** macOS and Linux with Node 24+ are supported and tested. The
  launchd service installer is macOS only. Windows is untested.
- **Codex wake** requires the optional patched Codex candidate; stock Codex is
  assumed not to act on the wake hint and is pull-only.
- **Drop hints** create hint files only. This kit ships no receiver or cleanup,
  and no end-to-end wake over drop hints has been demonstrated.
- **Pi and Crush adapters** are not shipped or claimed working.
- **No npm publish and no signing/notarization:** artifacts are plain tarballs
  verified by SHA-256, not by a code-signing identity.
- The optional Codex archive under `packages/` in the delivery kit is a local
  dev-profile candidate for Apple Silicon macOS, not a portable or notarized
  production release, and is a different artifact from the MCP server.
