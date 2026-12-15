#!/usr/bin/env bash
# Verify the exact Android release before staging it and again in the release workflow.
set -euo pipefail
apk="${1:?APK path required}"
version="${2:?Android versionName required}"
sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
tools="$sdk/build-tools/36.0.0"
if [[ ! -x "$tools/apksigner" ]]; then
  tools="$(find "$sdk/build-tools" -name apksigner -type f | sort | tail -1)"
  tools="${tools%/apksigner}"
fi
cert=d7af3f04f5b3928aef0c7e5199257b6eec9f8a670f4685693647b8aa8c3c179f
signers="$("$tools/apksigner" verify --print-certs "$apk")"
[[ "$(echo "$signers" | sed -n 's/^Signer #[0-9]* certificate SHA-256 digest: //p')" == "$cert" ]] || { echo "Wrong Android release signer" >&2; exit 1; }
info="$("$tools/aapt" dump badging "$apk")"
package="$(echo "$info" | grep '^package:')"
echo "$package"
[[ "$package" == "package: name='com.partyline' "*"versionName='$version'"* ]] || { echo "Wrong package or version" >&2; exit 1; }
[[ "$info" != *application-debuggable* ]] || { echo "Refusing a debuggable APK" >&2; exit 1; }
for abi in arm64-v8a armeabi-v7a; do
  unzip -tq "$apk" "lib/$abi/libdfjni.so"
done
