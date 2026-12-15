#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 3 ]; then
  echo "Usage: scripts/build-launcher.sh <new Beansie.app path> <checkout> <node binary>" >&2
  exit 64
fi

root="$(cd "$(dirname "$0")/.." && pwd)"
app="$1"
checkout="$(realpath "$2")"
node_bin="$(realpath "$3")"
identity="${IDENTITY:-}"
if [ -z "$identity" ]; then
  identity="$(security find-identity -v -p codesigning | awk '/"Apple Development: / { print $2 }')"
  if [[ -z "$identity" || "$identity" == *$'\n'* ]]; then
    echo "Set IDENTITY to one signing identity from security find-identity -v -p codesigning." >&2
    exit 1
  fi
fi

mkdir "$app"
mkdir -p "$app/Contents/MacOS"
info="$app/Contents/Info.plist"
cp "$root/launchd/Info.plist" "$info"
plutil -insert BeansieRoot -string "$checkout" "$info"
plutil -insert BeansieNode -string "$node_bin" "$info"
plutil -insert BeansieSource -string "$(shasum -a 256 "$root/launchd/Beansie.swift" | cut -d' ' -f1)" "$info"
xcrun swiftc -O "$root/launchd/Beansie.swift" -o "$app/Contents/MacOS/Beansie"
codesign --force --options runtime --sign "$identity" "$app"
codesign --verify --strict --verbose=2 "$app"
