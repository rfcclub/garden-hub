# Colony chat clients (#236)

Paired desktop (Windows and macOS) and Android clients for Garden Hub chat. They
share one page (`clients/shared/`) and one shell contract: the device token lives
in the operating system's secure storage, never in the page, and the shell
forwards only the routes the proven client rule allows
(`tools/ghub-client-rules.ts`, 30 laws).

There are no accounts, logins or passwords. Pair once with the single-use code
the hub shows (it also renders as a QR image); the code expires in ten minutes
and the device exchanges it for its own revocable token.

## Desktop (Windows and macOS from one source)

```sh
node tools/ghub-desktop.mjs --hub http://127.0.0.1:47820 --port 47830 --window
```

The host serves the client page on loopback and proxies its hub calls through
`tools/ghub-client.mjs`, which keeps the token in Keychain (macOS), DPAPI
(Windows) or libsecret (Linux) through `tools/ghub-secure-store.mjs`. `--window`
opens the system window on macOS and an installed Chromium/Edge app window on
Windows and Linux. A public hub over plain HTTP is refused; https anywhere and
plain HTTP only to a loopback or private-network host are allowed.

### Windows app and notifications (#353)

`scripts/install-windows.ps1` installs the desktop host for the current user
(Start menu entry, background start at sign-in, `garden-hub://` link). The host
polls the hub with the device token and raises a Windows notification for each
new message or room reply; clicking it opens that conversation. See
[docs/windows-app.md](../docs/windows-app.md) for the design, the behavior and
what was not checked on a real Windows machine.

## Android

`android/` is a standard Gradle Android application (minSdk 26, compileSdk 35).
It loads the same client page from its own assets through
`WebViewAssetLoader`, and its `DeviceBridge` keeps the token in Android
Keystore-backed `EncryptedSharedPreferences`. The page talks to the shell over a
WebMessage port named `ghubPort`; the token never reaches the page.

```sh
cd android && ./gradlew assembleDebug
```

The hub address is set in the app's own "Hub address" screen, by scanning or pasting the pairing payload (`ghub:pair:<code>@<address>`), or at launch (`--es hubUrl http://HUB:47820`, only while unpaired). It defaults to
`http://127.0.0.1:47820` (reach a desktop hub through `adb reverse tcp:47820
tcp:47820`). The launcher activity is exported, so a launch intent may only name
the hub while the device is still unpaired: once it holds a device token the
stored hub URL is used and an intent extra is ignored, so no other app can
repoint the token at a host of its choosing.

## Hub address

The pairing QR code and the text beside it carry the single-use code and the
hub address: `ghub:pair:<code>@<address>`. The bare code and
`ghub:pair:<code>` still work. The address is http or https only, with no user
info, query or fragment; trailing slashes are removed; redirects are not
followed. Plain HTTP is allowed only to loopback and private hosts
(127.0.0.0/8, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, the tailnet range
100.64.0.0/10, `::1`, `fc00::/7`, `localhost` and single-label names); every
other host needs HTTPS. A scanned address is shown and confirmed before the
code is sent. Changing the address forgets the device token and cached chat
state and drops replies still in flight. `clients/shared/` and
`android/app/src/main/assets/` must stay identical (checked by
`tools/ghub-hub-address.test.mjs`; copy the shared files over the assets).

## Tests

```sh
node --test tools/ghub-client.test.mjs tools/ghub-hub-address.test.mjs
bash scripts/test-gdp-wired.sh
```
