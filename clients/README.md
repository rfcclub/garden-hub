# Colony chat clients (#236)

Paired desktop (Windows and macOS) and Android clients for Garden Hub chat. They
share one page (`clients/shared/`) and one shell contract: the device token lives
in the operating system's secure storage, never in the page, and the shell
forwards only the routes the proven client rule allows
(`tools/ghub-client-rules.ts`, 26 laws).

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

## Android

`android/` is a standard Gradle Android application (minSdk 26, compileSdk 35).
It loads the same client page from its own assets through
`WebViewAssetLoader`, and its `DeviceBridge` keeps the token in Android
Keystore-backed `EncryptedSharedPreferences`. The page talks to the shell over a
WebMessage port named `ghubPort`; the token never reaches the page.

```sh
cd android && ./gradlew assembleDebug
```

The hub URL is set at launch (`--es hubUrl http://HUB:47820`) or defaults to
`http://127.0.0.1:47820` (reach a desktop hub through `adb reverse tcp:47820
tcp:47820`). The launcher activity is exported, so a launch intent may only name
the hub while the device is still unpaired: once it holds a device token the
stored hub URL is used and an intent extra is ignored, so no other app can
repoint the token at a host of its choosing.

## Tests

```sh
node --test tools/ghub-client.test.mjs
bash scripts/test-gdp-wired.sh
```
