#!/usr/bin/env bash
set -euo pipefail

AAB="${1:-}"
EXPECTED_APP_ID="com.anima.gardenhub"

if [ -z "$AAB" ] || [ ! -f "$AAB" ]; then
  echo "ERROR: release bundle not found: $AAB" >&2
  exit 1
fi

echo "==> Verifying bundle signature"
VERIFY_OUT="$(jarsigner -verify "$AAB" 2>&1)"
if [[ "$VERIFY_OUT" != *"jar verified."* ]]; then
  echo "ERROR: bundle signature verification failed" >&2
  exit 1
fi
echo "signature: valid"

echo "==> Certificate SHA-256 fingerprint"
CERT_OUT="$(keytool -printcert -jarfile "$AAB")"
FINGERPRINT="$(printf '%s\n' "$CERT_OUT" | awk '/SHA256:/{sub(/^[[:space:]]+/, ""); print; exit}')"
if [ -z "$FINGERPRINT" ]; then
  echo "ERROR: could not read certificate SHA-256 fingerprint" >&2
  exit 1
fi
echo "$FINGERPRINT"

echo "==> Checking application id ($EXPECTED_APP_ID)"
MANIFEST_STRINGS="$(unzip -p "$AAB" base/manifest/AndroidManifest.xml | strings)"
if ! grep -qF "$EXPECTED_APP_ID" <<<"$MANIFEST_STRINGS"; then
  echo "ERROR: bundle manifest does not declare expected application id $EXPECTED_APP_ID" >&2
  exit 1
fi
echo "applicationId: $EXPECTED_APP_ID"

echo "==> Checking native library 16 KB page alignment"
TMPDIR_SO="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_SO"' EXIT
mapfile -t SO_FILES < <(unzip -Z1 "$AAB" '*.so' 2>/dev/null || true)
if [ "${#SO_FILES[@]}" -eq 0 ]; then
  echo "native libs: none (16 KB alignment check N/A)"
  exit 0
fi

for entry in "${SO_FILES[@]}"; do
  case "$entry" in
    *arm64-v8a*|*x86_64*)
      unzip -q -o "$AAB" "$entry" -d "$TMPDIR_SO"
      ALIGN="$(readelf -l "$TMPDIR_SO/$entry" | awk '/LOAD/{getline; if ($0 ~ /0x/) print $NF}' | sort -u)"
      if [ -z "$ALIGN" ]; then
        echo "ERROR: $entry has no readable LOAD segment alignment; nothing verified" >&2
        exit 1
      fi
      for val in $ALIGN; do
        dec=$((val))
        if [ "$dec" -lt 16384 ]; then
          echo "ERROR: $entry has LOAD segment alignment $val (< 16 KB)" >&2
          exit 1
        fi
      done
      echo "aligned (>= 16 KB): $entry"
      ;;
  esac
done
