# Android release build (Google Play internal testing)

This app uses **Play App Signing**. Google holds the app signing key; the `play-release` environment secrets hold only the **upload key**, which can be reset in Play Console if lost. Still keep an offline backup of the upload keystore and its passwords outside GitHub.

## 1. Create the upload key (once, on a trusted machine)

```bash
keytool -genkeypair -v \
  -keystore garden-hub-upload.jks \
  -keyalg RSA -keysize 2048 -validity 10000 \
  -alias garden-hub-upload
base64 -i garden-hub-upload.jks | tr -d '\n' > garden-hub-upload.b64
```

Back up `garden-hub-upload.jks` and both passwords offline. Delete `garden-hub-upload.b64` after adding the secret. Never commit any keystore file.

## 2. Configure GitHub

1. Create a GitHub Environment named `play-release` and restrict deployment branches to `main` only.
2. Add four secrets to the `play-release` environment. Do not add them as repository secrets: a workflow on any branch can read repository secrets.
   - `ANDROID_KEYSTORE_BASE64`: contents of `garden-hub-upload.b64`
   - `ANDROID_KEYSTORE_PASSWORD`: keystore password
   - `ANDROID_KEY_ALIAS`: key alias (for example `garden-hub-upload`)
   - `ANDROID_KEY_PASSWORD`: key password

## 3. Build and upload manually

- The release workflow (`.github/workflows/android-release.yml`) runs only on `main` pushes touching `android/` or `clients/shared/`, or on manual `workflow_dispatch` on `main`. It never runs on pull requests.
- `versionCode` is `GITHUB_RUN_NUMBER + 1000` (do not rename the workflow file, or `run_number` resets).
- Download the `garden-hub-android-release-aab` artifact (retained for 14 days; readable by anyone with read access to the repository; contains no secrets) and upload `app-release.aab` manually to the Google Play **Internal testing** track.
- The `applicationId` stays `com.anima.gardenhub`. It cannot be changed after the first upload.
- Publishing to Play stays a manual step; CI never uploads to Google Play.
