#!/usr/bin/env bash
# Fetch the pinned livekit-server binary as a Tauri sidecar:
#   apps/desktop/src-tauri/binaries/livekit-server-<target-triple>[.exe]
# Version: apps/desktop/livekit.version. Linux/Windows come from the GitHub release and are
# checked against its checksums.txt. On Apple silicon use a specific Homebrew bottle
# by digest so that a new formula version can't silently change or break a release.
#
# Usage: scripts/fetch-livekit.sh [target-triple ...]   (default: this machine's triple)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="$(tr -d ' \r\n' < "$ROOT/apps/desktop/livekit.version")"
V="${VERSION#v}"
OUT="$ROOT/apps/desktop/src-tauri/binaries"
mkdir -p "$OUT"
host_triple() { rustc -vV 2>/dev/null | tr -d '\r' | sed -n 's/^host: //p'; }
TRIPLES=("$@"); [ ${#TRIPLES[@]} -eq 0 ] && TRIPLES=("$(host_triple)")
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
BASE="https://github.com/livekit/livekit/releases/download/$VERSION"

# shasum on macOS, sha256sum on Linux and Git Bash (Windows CI)
sha() { if command -v shasum >/dev/null; then shasum -a 256 "$1"; else sha256sum "$1"; fi | cut -d' ' -f1; }

for T in "${TRIPLES[@]}"; do
  case "$T" in
    x86_64-unknown-linux-gnu)  ASSET="livekit_${V}_linux_amd64.tar.gz" ;;
    aarch64-unknown-linux-gnu) ASSET="livekit_${V}_linux_arm64.tar.gz" ;;
    x86_64-pc-windows-msvc)    ASSET="livekit_${V}_windows_amd64.zip" ;;
    aarch64-apple-darwin|x86_64-apple-darwin) ASSET="" ;;
    *) echo "unsupported target $T" >&2; exit 1 ;;
  esac
  EXT=""; [[ "$T" == *windows* ]] && EXT=".exe"
  DEST="$OUT/livekit-server-$T$EXT"
  if [ -z "$ASSET" ]; then
    if [ "$T" != "$(host_triple)" ]; then echo "macOS $T: run this on a Mac of that arch (brew bottle)" >&2; exit 1; fi
    if [ "$T" = aarch64-apple-darwin ]; then
      # Homebrew/homebrew-core@2344e23ef55b48f8b267f52c06a68d4e0d1655b3
      # Formula/l/livekit.rb, arm64_sequoia (the oldest supported bottle).
      case "$V" in
        1.13.11) WANT=1268330c7264fcc1626f673f5abb8cb1a1691344ac171f1941014c45fe4da214 ;;
        *) echo "Pin the Homebrew bottle SHA-256 for LiveKit $V in $0" >&2; exit 1 ;;
      esac
      # GHCR's anonymous pull header for public Homebrew bottles.
      curl -fsSL --retry 3 -H 'Authorization: Bearer QQ==' -o "$TMP/bottle.tar.gz" \
        "https://ghcr.io/v2/homebrew/core/livekit/blobs/sha256:$WANT"
      [ "$(sha "$TMP/bottle.tar.gz")" = "$WANT" ] || { echo "LiveKit bottle sha256 mismatch" >&2; exit 1; }
      tar -xzf "$TMP/bottle.tar.gz" -C "$TMP" "livekit/$V/bin/livekit-server"
      BIN="$TMP/livekit/$V/bin/livekit-server"
    else
      BIN="$(brew --prefix livekit)/bin/livekit-server"
    fi
    [ "$("$BIN" --version)" = "livekit-server version $V" ] || { echo "Expected LiveKit $V" >&2; exit 1; }
    cp -f "$BIN" "$DEST"
  else
    curl -fsSL --retry 3 -o "$TMP/$ASSET" "$BASE/$ASSET"
    curl -fsSL --retry 3 -o "$TMP/checksums.txt" "$BASE/checksums.txt"
    WANT="$(grep " $ASSET\$" "$TMP/checksums.txt" | cut -d' ' -f1)"
    GOT="$(sha "$TMP/$ASSET")"
    [ -n "$WANT" ] && [ "$WANT" = "$GOT" ] || { echo "sha256 mismatch for $ASSET: want $WANT got $GOT" >&2; exit 1; }
    mkdir -p "$TMP/x-$T"
    if [[ "$ASSET" != *.zip ]]; then
      tar -xzf "$TMP/$ASSET" -C "$TMP/x-$T"
    elif command -v unzip >/dev/null; then
      unzip -q -o "$TMP/$ASSET" -d "$TMP/x-$T"
    else
      # GitHub's Windows runners have Python but no longer include unzip.
      python -m zipfile -e "$TMP/$ASSET" "$TMP/x-$T"
    fi
    cp -f "$TMP/x-$T/livekit-server$EXT" "$DEST"
  fi
  chmod +x "$DEST"
  sha "$DEST" > "$DEST.sha256"
  echo "ok $T -> $(basename "$DEST") ($(cut -c1-16 < "$DEST.sha256")…)"
done
