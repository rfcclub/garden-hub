# Windows app and notifications (#353)

The Windows app is the desktop client from #236 (`tools/ghub-desktop.mjs`), installed for the current user, started from the Start menu, and kept running in the background so a new message raises a Windows notification with the window closed.

## What it builds on, and why

- **The #236 desktop host.** It already serves the shared client page, keeps the device token in Windows secure storage (DPAPI) and forwards only the routes the proven client rule allows. A second shell (Electron, Tauri) would add a runtime to ship and a second place that holds the token. The window is Edge in app mode, as before.
- **The Android notification rules.** The decision (`notifyDecision`, `cursorNext`, `summaryCollapsed` in `tools/ghub-notify-rules.ts`, 11 laws proven with gdp-wired) is imported unchanged. `tools/ghub-notify-poll.mjs` only maps hub answers onto it, so the two clients cannot drift apart. No new stateful rule was added, so there is no new law.
- **Windows' own toast API**, called from PowerShell (`tools/ghub-notify-windows.mjs`). No push service and no third-party module: the host polls the hub every 15 seconds with the device token, the way the Android service does.

## Install

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1
```

Run it from an extracted copy of this repository's files. It needs Node 22.18 or newer once, copies `node.exe` and the app into `%LOCALAPPDATA%\GardenHub`, and needs no administrator rights and no download. After that nothing needs a terminal or a checkout:

- a Start menu entry, "Garden Hub", opens the window;
- a sign-in entry starts the app in the background (no window) so notifications arrive;
- the `garden-hub://` link is registered for the user, so clicking a notification opens that conversation.

`scripts\uninstall-windows.ps1` removes all of it. Pair with the code the hub shows, then turn on "Notify me of new messages" (off by default, as on Android).

## Behavior

- A new direct message or a room reply from a member raises one notification. The owner's own messages never do. A backlog of two or more conversations is one summary.
- The cursor (the newest message seen, per hub address) is written to `%LOCALAPPDATA%\garden-hub\notify.json` before any toast is raised, so a message notifies at most once, also across a restart. The first poll after turning the setting on only sets the cursor. The file holds no token.
- The notification shows only "Garden Hub / New message" unless "Show message text" is on.
- A refused device token (revoked) stops notifications and drops the cursor. A toast the system refuses sets the state to "blocked" and is not retried.
- The hub address chosen in the app is kept in `hub.json` next to it, so the background app polls the same hub after a restart.
- Clicking a notification starts the app with `--open garden-hub://open?thread=...` (or `?room=...`). A copy that is already running receives the conversation and the page opens it; a notification for a room opens the room.

## Rooms and attachments

- **Rooms work.** A paired device may read rooms and send room messages (`/api/mail/rooms`). The room list now also carries `latest_id` and `latest_kind` so a reply can be told from the owner's own message.
- **Attachments work (#364).** A paired device may upload one file (`POST /api/mail/attachments`) and read one by id (`GET /api/mail/attachments/<id>`); both are allowed by the proven client rule, and the list and every other path under it stay owner-only. The shell carries the file bytes unchanged, up to 10 MiB, on those two routes only; every other route keeps the 64 KiB cap. The page attaches a file to a message or a reply (one recipient, four files at most), draws an image inline from a `data:` URL, shows other types as a download and an expired file as expired.

## Limits and checks not done

- The thread list shows only the latest message per conversation, so several messages in one conversation between two polls notify once.
- **No check on a real Windows machine was done.** The tests run on a non-Windows machine: they cover the decision, the persisted cursor, the toast document, the PowerShell command line (no shell, text on stdin), the installer's file list and the host routes. The PowerShell toast call, the installer, the sign-in entry, the `garden-hub://` click, DPAPI storage and the Edge window still need a run on Windows, recorded in the pull request.
